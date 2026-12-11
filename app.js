const API_ORIGINS = {
  production: "https://nest.rip/api",
  beta: "https://beta.nest.rip/api",
};
let ENDPOINTS = [];
let specLoadError = null;
let specLoaded = false;

const SCOPE_DETAILS = [
  ["identify", "Basic account identity and public profile"],
  ["email", "Your email address"],
  ["uploads.read", "View uploaded files and folders"],
  ["uploads.write", "Upload, organize, and delete files"],
  ["shorts.read", "View short links and statistics"],
  ["shorts.write", "Create and delete short links"],
  ["mail.read", "View email address and aliases"],
  ["mail.write", "Create, update, and delete email aliases"],
  ["domains", "API-key-only domain listing; not available as an OAuth scope"],
];
const OAUTH_SCOPE_DETAILS = [
  ["openid", "Authenticate the user (required by the authorization screen)"],
  ["identify", "Access the user's basic information"],
  ["email", "Access the user's email address"],
  ["uploads.read", "View uploads"],
  ["uploads.write", "Create, edit, and delete uploads"],
  ["shorts.read", "View short links"],
  ["shorts.write", "Create, edit, and delete short links"],
  ["mail.read", "View email address and aliases"],
  ["mail.write", "Create, edit, and delete mail aliases"],
];
const OAUTH_REDIRECT_URI = `${window.location.origin}/`;
const isOAuthAvailable = window.location.protocol === "https:" &&
  !["localhost", "127.0.0.1", "::1"].includes(window.location.hostname);
const savedAuthType = sessionStorage.getItem("nestdesk.authType") || "apiKey";
const savedCredential = sessionStorage.getItem("nestdesk.credential") || "";
const PAGE_TITLES = {
  overview: "Overview", files: "Files", folders: "Folders", shorts: "Short links",
  email: "Email aliases", domains: "Domains", profile: "Profile",
  explorer: "API explorer", settings: "Connection settings",
};

const state = {
  page: "overview",
  origin: sessionStorage.getItem("nestdesk.origin") || "production",
  authType: savedAuthType,
  oauthToken: sessionStorage.getItem("nestdesk.oauthToken") ?? (savedAuthType === "bearer" ? savedCredential : ""),
  apiKey: sessionStorage.getItem("nestdesk.apiKey") ?? (savedAuthType === "apiKey" ? savedCredential : ""),
  domainApiKey: sessionStorage.getItem("nestdesk.domainApiKey") || "",
  clientId: "",
  authorizationUrl: "https://nest.rip/oauth/authorize",
  redirectUri: "",
  settingsTab: "access",
  explorerIndex: 0,
  explorerResult: null,
  filesView: sessionStorage.getItem("nestdesk.filesView") || "list",
  selectedFileIds: new Set(),
  fileSelectionKey: "",
};
let pendingOAuth = null;
let shortDetailsById = new Map();
let filesById = new Map();
let fileSearchTimer = null;
let filesRenderSequence = 0;
try {
  pendingOAuth = JSON.parse(sessionStorage.getItem("nestdesk.pendingOAuth") || "null");
} catch {
  sessionStorage.removeItem("nestdesk.pendingOAuth");
}

const pageContent = document.getElementById("page-content");
const modal = document.getElementById("modal");
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));
const formatBytes = (bytes) => {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return "—";
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let size = value / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) { size /= 1024; index += 1; }
  return `${size.toFixed(size < 10 ? 1 : 0)} ${units[index]}`;
};
const formatDate = (value) => {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
};
const listFrom = (data, candidates) => {
  if (Array.isArray(data)) return data;
  for (const key of candidates) if (Array.isArray(data?.[key])) return data[key];
  return [];
};
function updateConnectionStatus() {
  const hasMainCredential = Boolean(state.oauthToken || state.apiKey);
  const credentials = [
    state.oauthToken ? "OAuth" : "",
    state.apiKey || state.domainApiKey ? "API key" : "",
  ].filter(Boolean);
  const connected = hasMainCredential || Boolean(state.domainApiKey);
  const domainOnly = !hasMainCredential && Boolean(state.domainApiKey);
  document.getElementById("connection-dot").classList.toggle("online", connected);
  document.getElementById("connection-label").textContent = domainOnly ? "Domains only" : connected ? "Connected" : "Not connected";
  document.getElementById("connection-detail").textContent = hasMainCredential
    ? `${credentials.join(" + ")} · ${state.origin}`
    : domainOnly ? `Domains API key · ${state.origin}`
    : "Add an API credential";
  document.getElementById("environment-label").textContent = state.origin === "beta" ? "Beta environment" : "Production";
}

function selectedAuth() {
  const selected = state.authType === "bearer"
    ? { credential: state.oauthToken, authType: "bearer" }
    : { credential: state.apiKey, authType: "apiKey" };
  if (selected.credential) return selected;
  if (state.oauthToken) return { credential: state.oauthToken, authType: "bearer" };
  if (state.apiKey) return { credential: state.apiKey, authType: "apiKey" };
  return selected;
}

function schemaExample(schema, schemas) {
  if (!schema) return "";
  if (schema.$ref) {
    const name = schema.$ref.split("/").pop();
    return schemaExample(schemas[name], schemas);
  }
  if (schema.format === "binary") return "";
  if (schema.default !== undefined) return schema.default;
  if (schema.enum?.length) return schema.enum[0];
  if (schema.type === "object") {
    return Object.fromEntries(Object.entries(schema.properties || {})
      .filter(([, property]) => property.format !== "binary")
      .map(([key, property]) => [key, schemaExample(property, schemas)]));
  }
  if (schema.type === "array") return [];
  if (schema.type === "boolean") return false;
  if (schema.type === "integer" || schema.type === "number") return 1;
  return "";
}

async function loadOpenApiSpec() {
  try {
    const response = await fetch("./nestrip-api.json");
    if (!response.ok) throw new Error(`Could not load nestrip-api.json (${response.status}).`);
    const spec = await response.json();
    if (!spec.paths || !spec.components?.schemas) throw new Error("nestrip-api.json is missing OpenAPI paths or schemas.");
    for (const server of spec.servers || []) {
      const key = server.description?.toLowerCase().includes("beta") ? "beta" : "production";
      API_ORIGINS[key] = server.url.replace(/\/$/, "");
    }
    ENDPOINTS = Object.entries(spec.paths).flatMap(([path, pathItem]) =>
      Object.entries(pathItem).filter(([method]) => ["get", "post", "put", "patch", "delete"].includes(method.toLowerCase()))
        .map(([method, operation]) => {
          const security = operation.security === undefined ? spec.security : operation.security;
          const scopes = [...new Set((security || []).flatMap((alternative) => Object.values(alternative).flat()))];
          const requestContent = operation.requestBody?.content || {};
          const mediaType = Object.keys(requestContent)[0];
          const bodySchema = requestContent[mediaType]?.schema;
          const pathParams = (operation.parameters || []).filter((item) => item.in === "path").map((item) => item.name);
          const queryParams = (operation.parameters || []).filter((item) => item.in === "query");
          const query = queryParams.length
            ? Object.fromEntries(queryParams.map((item) => [item.name, String(item.schema?.default ?? (item.schema?.type === "boolean" ? false : ""))]))
            : null;
          return {
            group: operation.tags?.[0] || "Other",
            method: method.toUpperCase(),
            path,
            summary: operation.summary || path,
            scopes,
            public: Array.isArray(operation.security) && operation.security.length === 0,
            params: pathParams,
            query,
            body: mediaType?.startsWith("application/json") || mediaType === "application/x-www-form-urlencoded"
              ? schemaExample(bodySchema, spec.components.schemas)
              : null,
            form: mediaType === "application/x-www-form-urlencoded",
            upload: mediaType === "multipart/form-data",
            confirm: method.toLowerCase() === "delete",
          };
        }));
    if (!ENDPOINTS.length) throw new Error("No supported API operations were found in nestrip-api.json.");
    specLoaded = true;
  } catch (error) {
    specLoadError = error;
  }
}

function safeExternalUrl(value) {
  if (!value) return "";
  try {
    const url = new URL(value, window.location.origin);
    return ["http:", "https:"].includes(url.protocol) ? url.href : "";
  } catch {
    return "";
  }
}

function shortLinkUrl(item) {
  const value = item.shortUrl || item.short;
  if (value) {
    if (/^https?:\/\//i.test(value)) return safeExternalUrl(value);
    if (value.includes(".")) return safeExternalUrl(`https://${value}`);
  }
  const identifier = item.identifier || value;
  if (!identifier) return "";
  const domain = item.domain || "nest.rip";
  const subDomain = item.subDomain || item.subdomain;
  const host = `${subDomain ? `${subDomain}.` : ""}${domain}`;
  return safeExternalUrl(`https://${host}/s/${encodeURIComponent(String(identifier).replace(/^\/+/, ""))}`);
}

class ApiError extends Error {
  constructor(message, status, details) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.details = details;
  }
}

async function apiRequest(path, options = {}) {
  const headers = new Headers(options.headers || {});
  const isDomainRequest = path.split("?")[0] === "/domains";
  const domainKey = state.domainApiKey || state.apiKey;
  const auth = isDomainRequest
    ? { credential: domainKey, authType: "apiKey" }
    : selectedAuth();
  const { credential, authType } = auth;
  if (credential && options.auth !== false) {
    headers.set("Authorization", authType === "bearer" ? `Bearer ${credential}` : credential);
  }
  let body = options.body;
  if (body && options.json !== false && !(body instanceof FormData) && !(body instanceof URLSearchParams)) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(body);
  }
  const base = API_ORIGINS[state.origin];
  let response;
  try {
    response = await fetch(`/api-proxy/${state.origin}${path}`, { method: options.method || "GET", headers, body, signal: options.signal });
  } catch (error) {
    if (error.name === "AbortError") throw error;
    throw new ApiError(`Could not reach the local API proxy for ${base}. Make sure server.py is running.`, 0);
  }
  const text = await response.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  if (!response.ok) {
    const message = data && typeof data === "object" ? (data.message || data.error || JSON.stringify(data)) : (data || response.statusText);
    throw new ApiError(`${response.status} ${response.statusText}: ${message}`, response.status, data);
  }
  return {
    data,
    response,
    rateLimit: {
      limit: response.headers.get("X-RateLimit-Limit"),
      remaining: response.headers.get("X-RateLimit-Remaining"),
      reset: response.headers.get("X-RateLimit-Reset"),
      retryAfter: response.headers.get("Retry-After"),
    },
  };
}

function toast(message, error = false) {
  const region = document.getElementById("toast-region");
  const item = document.createElement("div");
  item.className = `toast${error ? " error" : ""}`;
  item.textContent = message;
  region.append(item);
  window.setTimeout(() => item.remove(), 4200);
}

function loading() {
  pageContent.innerHTML = '<div class="loading"><span class="spinner"></span>Loading from nest.rip…</div>';
}

function heading(title, description, action = "") {
  return `<div class="page-heading"><div><div class="eyebrow">nest.rip workspace</div><h1>${esc(title)}</h1><p class="subtitle">${esc(description)}</p></div>${action}</div>`;
}

function panel(title, body, action = "") {
  return `<section class="panel"><div class="panel-header"><h2>${esc(title)}</h2>${action}</div>${body}</section>`;
}

function notice(message, type = "warning", title = "") {
  const icon = type === "error" ? "!" : type === "success" ? "✓" : "i";
  return `<div class="notice ${type}"><span class="notice-icon">${icon}</span><div>${title ? `<strong>${esc(title)}</strong>` : ""}<p>${esc(message)}</p></div></div>`;
}

function emptyState(title, message, icon = "◇") {
  return `<div class="empty-state"><div class="empty-icon">${icon}</div><strong>${esc(title)}</strong>${esc(message)}</div>`;
}

function errorPanel(error) {
  return notice(error.message || String(error), "error", "Request failed");
}

function go(page) {
  state.page = page;
  document.querySelectorAll(".nav-item[data-page]").forEach((item) => item.classList.toggle("active", item.dataset.page === page));
  document.getElementById("breadcrumb-current").textContent = PAGE_TITLES[page] || page;
  updateConnectionStatus();
  if (page === "settings") renderSettings();
  else renderPage();
}

async function renderPage() {
  if (!PAGE_TITLES[state.page]) return;
  const hasMainCredential = Boolean(state.oauthToken || state.apiKey);
  const hasDomainCredential = Boolean(state.domainApiKey || state.apiKey);
  if (!hasMainCredential && !(state.page === "domains" && hasDomainCredential) && !["overview", "settings", "explorer"].includes(state.page)) {
    pageContent.innerHTML = `${heading(PAGE_TITLES[state.page], "Connect your nest.rip account to get started.")}${connectionPrompt()}`;
    bindCommon();
    return;
  }
  loading();
  try {
    if (state.page === "overview") await renderOverview();
    else if (state.page === "files") await renderFiles();
    else if (state.page === "folders") await renderFolders();
    else if (state.page === "shorts") await renderShorts();
    else if (state.page === "email") await renderEmail();
    else if (state.page === "domains") await renderDomains();
    else if (state.page === "profile") renderProfile();
    else if (state.page === "explorer") renderExplorer();
  } catch (error) {
    const recoveryActions = {
      files: '<button class="button" data-action="upload">↑ &nbsp;Upload file</button>',
      folders: '<button class="button" data-action="folder">＋ &nbsp;New folder</button>',
      shorts: '<button class="button" data-action="short">＋ &nbsp;Create short link</button>',
      email: '<button class="button" data-action="alias">＋ &nbsp;New alias</button>',
    };
    pageContent.innerHTML = `${heading(PAGE_TITLES[state.page], "Manage your nest.rip account.", recoveryActions[state.page] || "")}${errorPanel(error)}<div style="height:14px"></div><button class="button secondary" id="retry-page">Try again</button>`;
    document.getElementById("retry-page")?.addEventListener("click", renderPage);
    bindCommon();
  }
}

function connectionPrompt() {
  return `${panel("Connect to your account", `<div class="panel-body"><p class="subtitle" style="line-height:1.6;margin-bottom:15px">OAuth and API keys have separate fields in Connection settings, so you can keep both. Domains always uses the API key; regular requests use your preferred authentication method. Credentials stay in this browser session only.</p><button class="button" data-open-settings>Configure connection</button></div>`)}`;
}

async function renderOverview() {
  if (!state.oauthToken && !state.apiKey) {
    pageContent.innerHTML = `
      ${heading("Welcome to Nest Desk", "Connect your account to manage your nest.rip workspace.")}
      <div class="dashboard-grid"><div>${connectionPrompt()}</div><div>${panel("What you can manage", `<div class="panel-body"><div class="quick-actions"><div class="quick-action"><span class="quick-action-icon">▤</span><span><strong>Files and folders</strong><small>Upload, organize, and inspect files</small></span></div><div class="quick-action"><span class="quick-action-icon">↗</span><span><strong>Short links</strong><small>Create links and review their statistics</small></span></div><div class="quick-action"><span class="quick-action-icon">✉</span><span><strong>Email and domains</strong><small>Manage aliases and view available domains</small></span></div><div class="quick-action"><span class="quick-action-icon">{ }</span><span><strong>API explorer</strong><small>Inspect and call every documented operation</small></span></div></div></div>`)}</div></div>`;
    bindCommon();
    return;
  }
  let fileInfo = null;
  let shortInfo = null;
  let recentFiles = [];
  let recentShorts = [];
  const overviewRequests = [
    ["File statistics", apiRequest("/files/info")],
    ["Short-link statistics", apiRequest("/shorts/info")],
    ["Recent files", apiRequest("/files?page=1&limit=5&sortColumn=created_at&sortDirection=desc")],
    ["Short-link list", apiRequest("/shorts/list?page=1&search=&sortColumn=created_at&sortDirection=desc")],
  ];
  const results = await Promise.allSettled(overviewRequests.map(([, request]) => request));
  if (results[0].status === "fulfilled") fileInfo = results[0].value.data;
  if (results[1].status === "fulfilled") shortInfo = results[1].value.data;
  if (results[2].status === "fulfilled") recentFiles = listFrom(results[2].value.data, ["files", "uploads", "data", "results"]);
  if (results[3].status === "fulfilled") recentShorts = listFrom(results[3].value.data, ["shorts", "links", "data", "results"]);
  const failures = results.flatMap((result, index) => result.status === "rejected"
    ? [`${overviewRequests[index][0]}: ${result.reason.message}`]
    : []);
  const fileTotal = fileInfo?.total ?? fileInfo?.totalFiles ?? fileInfo?.totalUploads ?? fileInfo?.count ?? results[2].value?.data?.totalUploads ?? recentFiles.length;
  const shortTotal = shortInfo?.total ?? shortInfo?.shortCount ?? shortInfo?.totalShorts ?? shortInfo?.count ?? recentShorts.length;
  const storageValue = fileInfo?.storage_used ?? fileInfo?.storageUsed ?? fileInfo?.totalSize ?? fileInfo?.usedQuota;
  const fileRows = recentFiles.length ? recentFiles.slice(0, 5).map(fileRow).join("") : `<tr><td colspan="4">${emptyState("No recent files", "Upload a file to see it here.", "▤")}</td></tr>`;
  const shortRows = recentShorts.length ? recentShorts.slice(0, 4).map((item) => `<tr><td>${shortLinkUrl(item) ? `<a class="link" href="${esc(shortLinkUrl(item))}" target="_blank" rel="noopener">${esc(item.short || item.shortUrl || item.identifier)}</a>` : esc(item.short || item.shortUrl || item.identifier || "Short link")}</td><td class="muted">${esc(item.views ?? item.uniqueViews ?? 0)} views</td></tr>`).join("") : `<tr><td colspan="2">${emptyState("No short links yet", "Create a short link to get started.", "↗")}</td></tr>`;
  pageContent.innerHTML = `
    ${heading("Good to see you", "A live snapshot of your nest.rip workspace.", '<button class="button secondary" data-reload>↻ &nbsp;Refresh</button>')}
    ${failures.length ? `<div style="margin-bottom:16px">${notice(failures.join(" · "), "warning", `${failures.length} of 4 overview requests failed`)}</div>` : ""}
    <div class="stats-grid">
      <article class="stat-card"><div class="stat-label">Total files <span class="stat-icon">▤</span></div><div class="stat-value">${esc(fileTotal)}</div><div class="stat-foot">Uploaded to your account</div></article>
      <article class="stat-card"><div class="stat-label">Storage used <span class="stat-icon">▰</span></div><div class="stat-value">${storageValue == null ? "—" : esc(formatBytes(storageValue))}</div><div class="stat-foot">Reported by file statistics</div></article>
      <article class="stat-card"><div class="stat-label">Short links <span class="stat-icon">↗</span></div><div class="stat-value">${esc(shortTotal)}</div><div class="stat-foot">Created from your account</div></article>
      <article class="stat-card"><div class="stat-label">Link visits <span class="stat-icon">◉</span></div><div class="stat-value">${esc(shortInfo?.views ?? shortInfo?.totalViews ?? shortInfo?.clicks ?? "—")}</div><div class="stat-foot">Total recorded views</div></article>
    </div>
    <div class="dashboard-grid">
      <div style="display:grid;gap:16px">
        ${panel("Recent files", `<div class="table-wrap"><table><thead><tr><th>File</th><th>Size</th><th>Uploaded</th><th></th></tr></thead><tbody>${fileRows}</tbody></table></div>`, '<button class="button ghost small" data-page="files">View all →</button>')}
        ${panel("Recent short links", `<div class="table-wrap"><table><thead><tr><th>Short URL</th><th>Activity</th></tr></thead><tbody>${shortRows}</tbody></table></div>`, '<button class="button ghost small" data-page="shorts">View all →</button>')}
      </div>
      <div style="display:grid;gap:16px">
        ${panel("Quick actions", `<div class="panel-body"><div class="quick-actions">
          <button class="quick-action" data-action="upload"><span class="quick-action-icon">↑</span><span><strong>Upload a file</strong><small>Share files from your workspace</small></span></button>
          <button class="quick-action" data-action="short"><span class="quick-action-icon">↗</span><span><strong>Shorten a URL</strong><small>Create a nest.rip short link</small></span></button>
          <button class="quick-action" data-action="folder"><span class="quick-action-icon">▰</span><span><strong>New folder</strong><small>Organize your uploads</small></span></button>
          <button class="quick-action" data-action="alias"><span class="quick-action-icon">✉</span><span><strong>Add an email alias</strong><small>Manage mail forwarding</small></span></button>
        </div></div>`)}
        ${panel("Connection", `<div class="panel-body">${state.oauthToken || state.apiKey ? notice(`Using ${selectedAuth().authType === "apiKey" ? "API key" : "OAuth access token"} for regular requests on the ${state.origin} API.`, "success", "Connected") : notice("Add an API key or OAuth token to load your workspace.", "warning", "Not connected")}<div style="margin-top:12px"><button class="button secondary small" data-open-settings>Manage connection</button></div></div>`)}
      </div>
    </div>`;
  bindCommon();
}

function fileRow(file) {
  const name = file.originalFilename || file.original_filename || file.filename || "Untitled file";
  const extension = (name.split(".").pop() || "FILE").slice(0, 4).toUpperCase();
  const url = safeExternalUrl(file.accessibleURL || file.fileURL);
  const primary = url ? `<a class="link" href="${esc(url)}" target="_blank" rel="noopener">${esc(name)}</a>` : esc(name);
  const metadata = [file.folderName || file.folder, file.mimeType || file.mime_type, file.archived ? "Archived" : null, file.id].filter(Boolean).join(" · ");
  return `<tr><td><div class="primary-cell"><span class="file-type">${esc(extension)}</span><span>${primary}<span class="table-sub">${esc(metadata)}</span></span></div></td><td>${esc(formatBytes(file.size))}</td><td>${esc(formatDate(file.createdAt || file.created_at))}</td><td><div class="row-actions"><button class="button ghost small" data-file-info="${esc(file.id)}">Details</button><button class="button ghost small" data-copy="${esc(url || "")}" title="Copy file URL">Copy link</button><button class="button danger small" data-delete-file="${esc(file.id)}">Delete</button></div></td></tr>`;
}

function fileName(file) {
  return file.originalFilename || file.original_filename || file.filename || "Untitled file";
}

function fileMimeType(file) {
  return file.mimeType || file.mime_type || "";
}

function filePreviewUrl(file) {
  return safeExternalUrl(file.accessibleURL || file.fileURL);
}

function filePreviewButton(file) {
  const url = filePreviewUrl(file);
  if (!url) return "";
  const type = fileMimeType(file);
  return type.startsWith("image/")
    ? `<button class="button ghost small" data-preview-file="${esc(file.id)}">Preview</button>`
    : `<a class="button ghost small" href="${esc(url)}" target="_blank" rel="noopener">Open</a>`;
}

function fileTile(file) {
  const id = String(file.id || "");
  const name = fileName(file);
  const url = filePreviewUrl(file);
  const mime = fileMimeType(file);
  const thumbnail = mime.startsWith("image/") && url
    ? `<img src="${esc(url)}" alt="" loading="lazy">`
    : `<span class="file-type large">${esc((name.split(".").pop() || "FILE").slice(0, 4).toUpperCase())}</span>`;
  return `<article class="drive-card">
    <div class="drive-card-preview">${thumbnail}</div>
    <div class="drive-card-body">
      <label class="drive-card-select"><input type="checkbox" data-file-select="${esc(id)}" ${state.selectedFileIds.has(id) ? "checked" : ""} aria-label="Select ${esc(name)}"><span>${esc(name)}</span></label>
      <p>${esc(formatBytes(file.size))} <span aria-hidden="true">·</span> ${esc(formatDate(file.createdAt || file.created_at))}</p>
      <div class="drive-card-actions">${filePreviewButton(file)}<button class="button ghost small" data-file-info="${esc(id)}">Details</button></div>
    </div>
  </article>`;
}

async function renderFiles(query = "", page = 1, sortColumn = "created_at", showPastes = false) {
  const renderSequence = ++filesRenderSequence;
  loading();
  try {
    const selectionKey = JSON.stringify([query, page, sortColumn, showPastes]);
    if (state.fileSelectionKey !== selectionKey) {
      state.selectedFileIds.clear();
      state.fileSelectionKey = selectionKey;
    }
    const params = new URLSearchParams({ page: String(page), limit: "100", sortColumn, sortDirection: sortColumn === "filename" ? "asc" : "desc" });
    if (query) params.set("search", query);
    if (showPastes) params.set("showPastes", "true");
    const [{ data }, { data: info }] = await Promise.all([
      apiRequest(`/files?${params}`),
      apiRequest("/files/info").catch(() => ({ data: null })),
    ]);
    if (renderSequence !== filesRenderSequence || state.page !== "files") return;
    const files = listFrom(data, ["files", "uploads", "data", "results"]);
    filesById = new Map(files.filter((file) => file?.id != null).map((file) => [String(file.id), file]));
    const total = data?.total ?? data?.totalUploads ?? data?.totalFiles ?? files.length;
    const pageCount = Math.max(1, data?.totalPages ?? Math.ceil(total / 100));
    document.getElementById("file-count").textContent = total || "";
    const rows = files.length ? files.map((file) => {
      const id = String(file.id || "");
      const name = fileName(file);
      const mime = fileMimeType(file);
      const extension = (name.split(".").pop() || "FILE").slice(0, 4).toUpperCase();
      const metadata = [file.folderName || file.folder, mime, file.archived ? "Archived" : null].filter(Boolean).join(" · ");
      const url = filePreviewUrl(file);
      const primary = url ? `<a class="link" href="${esc(url)}" target="_blank" rel="noopener">${esc(name)}</a>` : esc(name);
      return `<tr><td><div class="drive-file-cell"><input type="checkbox" data-file-select="${esc(id)}" ${state.selectedFileIds.has(id) ? "checked" : ""} aria-label="Select ${esc(name)}"><span class="file-type">${esc(extension)}</span><span>${primary}<span class="table-sub">${esc(metadata)}</span></span></div></td><td>${esc(formatBytes(file.size))}</td><td>${esc(formatDate(file.createdAt || file.created_at))}</td><td><div class="row-actions">${filePreviewButton(file)}<button class="button ghost small" data-file-info="${esc(id)}">Details</button><button class="button ghost small" data-copy="${esc(url)}" title="Copy file URL" ${url ? "" : "disabled"}>Copy</button><button class="button danger small" data-delete-file="${esc(id)}">Delete</button></div></td></tr>`;
    }).join("") : `<tr><td colspan="5">${emptyState("No files found", query ? "Try another search." : "Drop files here or upload your first file.", "▤")}</td></tr>`;
    const selectedCount = state.selectedFileIds.size;
    const fileContent = state.filesView === "grid"
      ? `<div class="drive-grid">${files.length ? files.map(fileTile).join("") : emptyState("No files found", query ? "Try another search." : "Upload to get started.", "▤")}</div>`
      : `<div class="table-wrap"><table><thead><tr><th><input type="checkbox" id="select-visible-files" aria-label="Select all files on this page"></th><th>File</th><th>Size</th><th>Uploaded</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
    pageContent.innerHTML = `
      ${heading("Your files", "A cleaner home for uploads—search, preview, and organize everything in one place.", '<button class="button" data-action="upload">↑ &nbsp;Upload files</button>')}
      <section class="panel file-browser">
      <div class="panel-header file-browser-header"><div><h2>All files <span class="badge">${esc(total)}</span></h2><p>${(info?.storage_used ?? info?.storageUsed ?? info?.totalSize ?? info?.usedQuota) != null ? `${esc(formatBytes(info.storage_used ?? info.storageUsed ?? info.totalSize ?? info.usedQuota))} stored` : "Your uploads and pastes"}</p></div><div class="toolbar"><input class="input search-box" id="file-search" placeholder="Search your files…" value="${esc(query)}"><select id="file-sort" class="select toolbar-select"><option value="created_at" ${sortColumn === "created_at" ? "selected" : ""}>Newest first</option><option value="filename" ${sortColumn === "filename" ? "selected" : ""}>Name A–Z</option><option value="size" ${sortColumn === "size" ? "selected" : ""}>Largest first</option></select><select id="file-pastes" class="select toolbar-select"><option value="false" ${!showPastes ? "selected" : ""}>All files</option><option value="true" ${showPastes ? "selected" : ""}>Pastes</option></select><div class="view-toggle" role="group" aria-label="File layout"><button class="button ghost small ${state.filesView === "list" ? "active" : ""}" data-files-view="list" aria-label="List view">☷</button><button class="button ghost small ${state.filesView === "grid" ? "active" : ""}" data-files-view="grid" aria-label="Grid view">▦</button></div></div></div>
      <div class="dropzone file-dropzone" id="file-dropzone"><span class="dropzone-icon">↑</span><span><strong>Drop files to upload</strong><small>or choose files · uploads are sent securely to your Nest account</small></span><button class="button secondary small" data-action="upload">Browse files</button></div>
      <div class="bulk-toolbar" id="bulk-toolbar" ${selectedCount ? "" : "hidden"}><span><strong id="selected-file-count">${selectedCount}</strong> selected</span><button class="button secondary small" id="select-all-files">Select page</button><button class="button secondary small" id="add-files-to-folder">Add to folder</button><button class="button danger small" id="delete-selected-files" ${selectedCount ? "" : "disabled"}>Delete selected</button></div>
      ${fileContent}
      <div class="panel-header"><span class="muted" style="font-size:10px">Page ${page} of ${pageCount} · ${esc(total)} uploads</span><div class="toolbar"><button class="button secondary small" id="file-prev" ${page <= 1 ? "disabled" : ""}>← Previous</button><button class="button secondary small" id="file-next" ${page >= pageCount ? "disabled" : ""}>Next →</button></div></div></section>`;
    document.getElementById("file-search").addEventListener("input", (event) => {
      clearTimeout(fileSearchTimer);
      const nextQuery = event.currentTarget.value.trim();
      fileSearchTimer = setTimeout(() => renderFiles(nextQuery, 1, sortColumn, showPastes), 300);
    });
    document.getElementById("file-sort").addEventListener("change", (event) => renderFiles(query, 1, event.currentTarget.value, showPastes));
    document.getElementById("file-pastes").addEventListener("change", (event) => renderFiles(query, 1, sortColumn, event.currentTarget.value === "true"));
    document.getElementById("file-prev").addEventListener("click", () => renderFiles(query, page - 1, sortColumn, showPastes));
    document.getElementById("file-next").addEventListener("click", () => renderFiles(query, page + 1, sortColumn, showPastes));
    document.querySelectorAll("[data-files-view]").forEach((button) => button.addEventListener("click", () => {
      state.filesView = button.dataset.filesView;
      sessionStorage.setItem("nestdesk.filesView", state.filesView);
      renderFiles(query, page, sortColumn, showPastes);
    }));
    document.querySelectorAll("[data-file-select]").forEach((checkbox) => checkbox.addEventListener("change", () => {
      if (checkbox.checked) state.selectedFileIds.add(checkbox.dataset.fileSelect);
      else state.selectedFileIds.delete(checkbox.dataset.fileSelect);
      updateFileSelection(files);
    }));
    document.getElementById("select-visible-files")?.addEventListener("change", (event) => {
      document.querySelectorAll("[data-file-select]").forEach((checkbox) => {
        checkbox.checked = event.currentTarget.checked;
        if (checkbox.checked) state.selectedFileIds.add(checkbox.dataset.fileSelect);
        else state.selectedFileIds.delete(checkbox.dataset.fileSelect);
      });
      updateFileSelection(files);
    });
    document.getElementById("select-all-files")?.addEventListener("click", () => {
      files.forEach((file) => state.selectedFileIds.add(String(file.id)));
      renderFiles(query, page, sortColumn, showPastes);
    });
    document.getElementById("add-files-to-folder")?.addEventListener("click", () => {
      actionAddFilesToFolder([...state.selectedFileIds], query, page, sortColumn, showPastes).catch((error) => toast(error.message, true));
    });
    document.getElementById("delete-selected-files")?.addEventListener("click", () => deleteSelectedFiles(query, page, sortColumn, showPastes));
    document.querySelectorAll("[data-preview-file]").forEach((button) => button.addEventListener("click", () => previewFile(filesById.get(button.dataset.previewFile))));
    const dropzone = document.getElementById("file-dropzone");
    dropzone.addEventListener("dragover", (event) => { event.preventDefault(); dropzone.classList.add("dragging"); });
    dropzone.addEventListener("dragleave", (event) => { if (!dropzone.contains(event.relatedTarget)) dropzone.classList.remove("dragging"); });
    dropzone.addEventListener("drop", (event) => {
      event.preventDefault();
      dropzone.classList.remove("dragging");
      const filesToUpload = [...(event.dataTransfer?.files || [])];
      if (filesToUpload.length) actionUpload(filesToUpload).catch((error) => toast(error.message, true));
    });
    bindCommon();
  } catch (error) {
    if (renderSequence !== filesRenderSequence || state.page !== "files") return;
    throw error;
  }
}

function updateFileSelection(files) {
  const count = state.selectedFileIds.size;
  const toolbar = document.getElementById("bulk-toolbar");
  toolbar.hidden = count === 0;
  document.getElementById("selected-file-count").textContent = String(count);
  document.getElementById("delete-selected-files").disabled = count === 0;
  const selectVisible = document.getElementById("select-visible-files");
  if (selectVisible) selectVisible.checked = files.length > 0 && files.every((file) => state.selectedFileIds.has(String(file.id)));
}

async function deleteSelectedFiles(query, page, sortColumn, showPastes) {
  const ids = [...state.selectedFileIds];
  if (!ids.length || !window.confirm(`Delete ${ids.length} selected ${ids.length === 1 ? "file" : "files"}? This cannot be undone.`)) return;
  let deleted = 0;
  const failures = [];
  for (const id of ids) {
    try {
      await apiRequest(`/files/${encodeURIComponent(id)}`, { method: "DELETE" });
      deleted += 1;
    } catch (error) {
      failures.push(error);
    }
  }
  state.selectedFileIds.clear();
  toast(failures.length
    ? `Deleted ${deleted}; ${failures.length} failed. ${failures[0].message}`
    : `Deleted ${deleted} ${deleted === 1 ? "file" : "files"}.`, failures.length > 0);
  renderFiles(query, page, sortColumn, showPastes);
}

function previewFile(file) {
  if (!file) return;
  const url = filePreviewUrl(file);
  const name = fileName(file);
  if (!url) return toast("This file has no safe preview URL.", true);
  const preview = fileMimeType(file).startsWith("image/")
    ? `<img class="file-preview-image" src="${esc(url)}" alt="${esc(name)}">`
    : `<p class="subtitle">Preview is available for images. Open this file in a new tab to view it.</p><a class="button secondary" href="${esc(url)}" target="_blank" rel="noopener">Open file ↗</a>`;
  openModal(name, preview, async () => modal.close(), "Done");
}

async function renderFolders() {
  const { data } = await apiRequest("/files/folders");
  const folders = listFrom(data, ["folders", "data", "results"]);
  const folderCards = folders.length ? folders.map((folder) => `
    <article class="resource-card"><div class="card-top"><div><h3>▰ &nbsp;${esc(folder.name || folder.slug || "Folder")}</h3><p>${esc(folder.fileCount ?? 0)} files · Updated ${esc(formatDate(folder.updatedAt))}</p></div><span class="badge ${folder.public ? "green" : ""}">${folder.public ? "Public" : "Private"}</span></div><div class="card-actions"><button class="button secondary small" data-edit-folder="${esc(folder.id)}" data-folder-name="${esc(folder.name || "")}" data-folder-color="">Rename</button><button class="button secondary small" data-folder-files="${esc(folder.id)}" data-folder-name="${esc(folder.name || folder.slug || "Folder")}">Manage files</button><button class="button danger small" data-delete-folder="${esc(folder.id)}">Delete</button></div></article>`).join("") : emptyState("No folders yet", "Create folders to organize your uploads.", "▰");
  pageContent.innerHTML = `
    ${heading("Folders", "Keep your uploads organized.", '<button class="button" data-action="folder">＋ &nbsp;New folder</button>')}
    <div class="split-layout"><section class="panel"><div class="panel-header"><h2>Your folders <span class="badge">${folders.length}</span></h2></div><div class="panel-body"><div class="card-list">${folderCards}</div></div></section>
    <aside>${panel("Folder tips", `<div class="panel-body"><p class="subtitle" style="line-height:1.65">Open Manage files to search your uploads and add or remove them with checkboxes. You can also select files from the Files page and add them to a folder in one action.</p><div class="divider"></div><button class="button secondary small" data-page="files">Browse files →</button></div>`)}</aside></div>`;
  bindCommon();
}

async function renderShorts() {
  const [listResult, statsResult] = await Promise.allSettled([
    apiRequest("/shorts/list?page=1&search=&sortColumn=created_at&sortDirection=desc"),
    apiRequest("/shorts/info"),
  ]);
  const listError = listResult.status === "rejected" ? listResult.reason : null;
  const statsError = statsResult.status === "rejected" ? statsResult.reason : null;
  const shorts = listResult.status === "fulfilled" ? listFrom(listResult.value.data, ["shorts", "links", "data", "results"]) : [];
  shortDetailsById = new Map(shorts.filter((item) => item?.id != null).map((item) => [String(item.id), item]));
  const statsData = statsResult.status === "fulfilled" ? statsResult.value.data : null;
  const shortCount = statsData?.shortCount ?? statsData?.totalShorts ?? statsData?.total ?? statsData?.count ?? shorts.length;
  const rows = shorts.length ? shorts.map((item) => {
    const url = shortLinkUrl(item);
    const label = item.short || item.shortUrl || item.identifier || "Short link";
    return `<tr><td><div class="primary-cell"><span class="file-type">↗</span><span>${url ? `<a class="link" href="${esc(url)}" target="_blank" rel="noopener">${esc(label)}</a>` : esc(label)}<span class="table-sub">${esc(item.url || item.target || "")}</span></span></div></td><td>${esc(item.views ?? item.uniqueViews ?? 0)}</td><td>${esc(formatDate(item.createdAt || item.created_at))}</td><td><div class="row-actions"><button class="button ghost small" data-short-info="${esc(item.id)}">Details</button><button class="button ghost small" data-copy="${esc(url)}">Copy</button><button class="button danger small" data-delete-short="${esc(item.id)}">Delete</button></div></td></tr>`;
  }).join("") : `<tr><td colspan="4">${emptyState(listError ? "Short-link list unavailable" : "No short links", listError ? "The API could not return your short-link list." : "Create your first short URL.", "↗")}</td></tr>`;
  const listErrorMessage = listError?.status === 405
    ? "The production API rejected GET /shorts/list with 405. Short-link statistics load successfully, so this is not a missing shorts.read permission."
    : listError?.message;
  pageContent.innerHTML = `
    ${heading("Short links", "Create, organize, and track your short URLs.", '<button class="button" data-action="short">＋ &nbsp;Create short link</button>')}
    ${statsData ? `<div class="stats-grid" style="grid-template-columns:repeat(2,minmax(0,1fr));max-width:480px"><article class="stat-card"><div class="stat-label">Short links <span class="stat-icon">↗</span></div><div class="stat-value">${esc(shortCount)}</div><div class="stat-foot">Tracked on your account</div></article><article class="stat-card"><div class="stat-label">Total visits <span class="stat-icon">◉</span></div><div class="stat-value">${esc(statsData.views ?? statsData.totalViews ?? statsData.clicks ?? "—")}</div><div class="stat-foot">Across your short links</div></article></div>` : ""}
    ${statsError ? `<div style="margin-bottom:14px">${notice(statsError.message, "warning", "Statistics unavailable")}</div>` : ""}
    ${listError ? `<div style="margin-bottom:14px">${notice(listErrorMessage, "error", "Could not list short links")}</div>` : ""}
    <section class="panel"><div class="panel-header"><h2>Your short URLs <span class="badge">${esc(shortCount)}</span></h2></div><div class="table-wrap"><table><thead><tr><th>Short URL</th><th>Views</th><th>Created</th><th></th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
  bindCommon();
}

async function renderEmail() {
  const { data } = await apiRequest("/email");
  const aliases = listFrom(data, ["aliases", "emailAliases", "data", "results"]);
  const emailAddress = data?.email || data?.address || data?.emailAddress || "Email service";
  const rows = aliases.length ? aliases.map((alias) => `<tr><td><div class="primary-cell"><span class="file-type">✉</span><span>${esc(alias.alias || "—")}<span class="table-sub">${esc(alias.id || "")}</span></span></div></td><td>${esc(alias.forwardTo || "—")}</td><td>${esc(formatDate(alias.createdAt))}</td><td><div class="row-actions"><button class="button secondary small" data-edit-alias="${esc(alias.id)}" data-alias="${esc(alias.alias || "")}" data-forward="${esc(alias.forwardTo || "")}">Edit</button><button class="button danger small" data-delete-alias="${esc(alias.id)}">Delete</button></div></td></tr>`).join("") : `<tr><td colspan="4">${emptyState("No email aliases", "Create an alias to forward mail to your inbox.", "✉")}</td></tr>`;
  pageContent.innerHTML = `
    ${heading("Email aliases", "Manage your nest.rip email forwarding.", '<button class="button" data-action="alias">＋ &nbsp;New alias</button>')}
    <div class="stats-grid" style="grid-template-columns:repeat(2,minmax(0,1fr));max-width:480px"><article class="stat-card"><div class="stat-label">Mail account <span class="stat-icon">✉</span></div><div class="stat-value" style="font-size:17px">${esc(emailAddress)}</div><div class="stat-foot">Your nest.rip email service</div></article><article class="stat-card"><div class="stat-label">Active aliases <span class="stat-icon">◎</span></div><div class="stat-value">${aliases.length}</div><div class="stat-foot">Forwarding destinations</div></article></div>
    <section class="panel"><div class="panel-header"><h2>Forwarding aliases</h2></div><div class="table-wrap"><table><thead><tr><th>Alias</th><th>Forward to</th><th>Created</th><th></th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
  bindCommon();
}

async function renderDomains() {
  const hasApiKey = Boolean(state.domainApiKey || state.apiKey);
  if (!hasApiKey) {
    pageContent.innerHTML = `
      ${heading("Domains", "View domains available to your account.")}
      ${notice("The domains endpoint does not accept OAuth. Add an API key in Connection settings; domains always uses it, while regular requests use your preferred authentication method.", "warning", "API key required")}
      <button class="button secondary" data-open-settings>Set up domain API key</button>`;
    bindCommon();
    return;
  }
  const { data } = await apiRequest("/domains");
  const domains = listFrom(data, ["domains", "data", "results"]);
  const rows = domains.length ? domains.map((domain) => `<tr><td><div class="primary-cell"><span class="file-type">◎</span><span>${esc(domain.domain || "—")}</span></div></td><td><span class="badge blue">${esc(domain.type || "Domain")}</span></td><td>${esc(domain.usableBy || "—")}</td><td>${domain.permanent ? '<span class="badge green">Permanent</span>' : esc(formatDate(domain.expiration))}</td></tr>`).join("") : `<tr><td colspan="4">${emptyState("No domains available", "The API returned no domains for this account.", "◎")}</td></tr>`;
  pageContent.innerHTML = `
    ${heading("Domains", "View domains available to your account.")}
    ${notice("Domains are read-only and use API-key authentication. If the API rejects your key, the domains permission may not be enabled for your account.", "warning", "Domain access")}
    <div style="height:14px"></div><section class="panel"><div class="panel-header"><h2>Available domains <span class="badge">${domains.length}</span></h2><button class="button ghost small" data-reload>↻ Refresh</button></div><div class="table-wrap"><table><thead><tr><th>Domain</th><th>Type</th><th>Usable by</th><th>Expires</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
  bindCommon();
}

function renderProfile() {
  pageContent.innerHTML = `
    ${heading("Public profile", "Look up a nest.rip profile by user ID.")}
    <div class="split-layout"><section class="panel"><div class="panel-header"><h2>Profile lookup</h2></div><div class="panel-body">
      <form id="profile-form" class="form-grid"><div class="field span-2"><label for="profile-id">User ID</label><input id="profile-id" name="id" class="input" placeholder="UUID" required><span class="help">The API provides public profile lookup by user ID. Use /oauth/userinfo for your own authenticated identity.</span></div><div class="form-actions span-2"><button class="button">Look up profile</button><button class="button secondary" type="button" id="my-profile">My identity</button></div></form>
    </div><div id="profile-result"></div></section>
    <aside>${panel("Profile fields", `<div class="panel-body"><p class="subtitle" style="line-height:1.65">The API may return profile stats, badges, avatar, profile settings, and invitation information based on profile visibility.</p></div>`)}</aside></div>`;
  document.getElementById("profile-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const id = new FormData(event.currentTarget).get("id");
    const result = document.getElementById("profile-result");
    result.innerHTML = '<div class="loading"><span class="spinner"></span>Loading profile…</div>';
    try {
      const { data } = await apiRequest(`/user/profile/${encodeURIComponent(id)}`);
      result.innerHTML = renderProfileData(data);
    } catch (error) { result.innerHTML = `<div style="padding:15px">${errorPanel(error)}</div>`; }
  });
  document.getElementById("my-profile").addEventListener("click", async () => {
    const result = document.getElementById("profile-result");
    result.innerHTML = '<div class="loading"><span class="spinner"></span>Loading your identity…</div>';
    try {
      const { data } = await apiRequest("/oauth/userinfo");
      result.innerHTML = renderProfileData(data);
    } catch (error) { result.innerHTML = `<div style="padding:15px">${errorPanel(error)}</div>`; }
  });
}

function renderProfileData(data) {
  if (!data || typeof data !== "object") return `<div class="panel-body">${esc(JSON.stringify(data))}</div>`;
  const cells = Object.entries(data).map(([key, value]) => {
    const printable = value && typeof value === "object" ? JSON.stringify(value) : String(value ?? "—");
    return `<tr><td class="muted">${esc(key)}</td><td>${esc(printable)}</td></tr>`;
  }).join("");
  return `<div class="table-wrap"><table><tbody>${cells}</tbody></table></div>`;
}

function renderSettings() {
  updateConnectionStatus();
  const isAccess = state.settingsTab === "access";
  pageContent.innerHTML = `
    ${heading("Connection settings", "Set up access to your nest.rip account and configure OAuth.")}
    <div class="settings-layout">
      <div class="settings-tabs">
        <button class="settings-tab ${isAccess ? "active" : ""}" data-settings-tab="access">API access</button>
        <button class="settings-tab ${!isAccess ? "active" : ""}" data-settings-tab="oauth">OAuth setup</button>
        <a class="settings-tab" href="https://nest.rip/api/docs" target="_blank" rel="noopener" style="text-decoration:none">API documentation ↗</a>
      </div>
      <div class="settings-content">${isAccess ? renderAccessSettings() : renderOAuthSettings()}</div>
    </div>`;
  bindSettings();
}

function renderAccessSettings() {
  const hasMainCredential = Boolean(state.oauthToken || state.apiKey);
  const hasCredentials = hasMainCredential || Boolean(state.domainApiKey);
  const connectionLabel = hasMainCredential ? "Connected" : state.domainApiKey ? "Domains only" : "Not connected";
  return `<section class="panel"><div class="panel-header"><h2>API connection</h2><span class="badge ${hasCredentials ? "green" : "orange"}">${connectionLabel}</span></div>
    <div class="panel-body"><form id="access-form" class="form-grid">
      <div class="field"><label for="api-environment">API environment</label><select class="select" id="api-environment" name="origin"><option value="production" ${state.origin === "production" ? "selected" : ""}>Production — nest.rip</option><option value="beta" ${state.origin === "beta" ? "selected" : ""}>Beta — beta.nest.rip</option></select></div>
      <div class="field"><label for="auth-type">Preferred auth for regular requests</label><select class="select" id="auth-type" name="authType"><option value="apiKey" ${state.authType === "apiKey" ? "selected" : ""}>API key</option><option value="bearer" ${state.authType === "bearer" ? "selected" : ""}>OAuth access token</option></select><span class="help">This preference does not change or replace either saved credential.</span></div>
      <div class="field span-2"><label for="oauth-token">OAuth access token</label><input class="input" id="oauth-token" name="oauthToken" type="password" autocomplete="off" placeholder="Paste your OAuth access token" value="${esc(state.oauthToken)}"><span class="help">Kept separate from your API key. Used for regular requests when OAuth is selected; OAuth login updates this field without replacing your API key.</span></div>
      <div class="field span-2"><label for="api-key">API key</label><input class="input" id="api-key" name="apiKey" type="password" autocomplete="off" placeholder="Paste your nest.rip API key" value="${esc(state.apiKey)}"><span class="help">Used for regular requests when API key is selected, and for /domains unless a separate Domains API key is entered.</span></div>
      <div class="field span-2"><label for="domain-api-key">Domains API key <span class="muted">(optional override)</span></label><input class="input" id="domain-api-key" name="domainApiKey" type="password" autocomplete="off" placeholder="Optional different API key for /domains" value="${esc(state.domainApiKey)}"><span class="help">Domains does not accept OAuth. By default, the API key above is used; enter a different key here only if needed.</span></div>
      <div class="form-actions span-2"><button class="button">Save connection</button><button class="button secondary" type="button" id="test-connection">Test connection</button>${hasCredentials ? '<button class="button danger" type="button" id="disconnect">Disconnect</button>' : ""}</div>
    </form>
    <div class="divider"></div>${notice("Treat API keys and OAuth tokens like passwords. Do not share them or commit them to source control. The local Python server or Cloudflare Worker forwards credentials to nest.rip and does not persist or log API requests.", "warning", "Credential safety")}
    </div></section>
    <div style="height:14px"></div>${panel("Permission scopes", `<div class="panel-body"><p class="subtitle" style="margin-bottom:14px">Each operation requires its listed permission. Some permissions are authentication-method-specific; the domains endpoint requires an API key rather than OAuth.</p><div class="scope-grid">${SCOPE_DETAILS.map(([name, description]) => `<div class="scope-option"><span class="badge blue">${esc(name)}</span><small>${esc(description)}</small></div>`).join("")}</div></div>`)}`;
}

function renderOAuthSettings() {
  return `<section class="panel"><div class="panel-header"><h2>OAuth authorization code flow</h2><span class="badge blue">OAuth 2.0</span></div><div class="panel-body">
    ${notice("Create an OAuth application in nest.rip Integrations → Applications first. Register this app's exact HTTPS redirect URI there. The client secret is configured as an encrypted Cloudflare Worker secret and never enters the browser.", "warning", "Before connecting")}
    ${notice("Nest.rip rejects scopes that are not allowed for your application. Start with identify only, then add uploads.read/uploads.write or other scopes only if the nest.rip application permits them. OpenID is marked as required for user authentication in Nest's scope picker, but leave it off unless that application allows it.", "warning", "If authorization reports an invalid scope")}
    ${isOAuthAvailable ? "" : notice("OAuth code exchange requires the deployed HTTPS Cloudflare Worker. Open your deployed site to authorize; the local Python server does not implement OAuth exchange. Use an API key or existing access token locally.", "error", "Use the deployed HTTPS app")}
    <form id="oauth-form" class="form-grid" style="margin-top:16px">
      <div class="field span-2"><label for="oauth-client-id">Client ID</label><input id="oauth-client-id" class="input" name="clientId" autocomplete="off" placeholder="Your OAuth application's client ID" value="${esc(state.clientId)}" required></div>
      <div class="field span-2"><label for="oauth-redirect">Redirect URI</label><input id="oauth-redirect" class="input" name="redirectUri" value="${OAUTH_REDIRECT_URI}" required readonly><span class="help">Add this exact value to your nest.rip application and Worker configuration.</span></div>
      <div class="field span-2"><label for="authorization-url">Authorization URL</label><input id="authorization-url" class="input" name="authorizationUrl" value="${esc(state.authorizationUrl)}" required><span class="help">The public authorization endpoint is not listed in the supplied API spec, so verify this URL in the nest.rip application setup if authorization fails.</span></div>
      <div class="field span-2"><span class="help">The Client ID must match <code>NESTRIP_CLIENT_ID</code> configured on the deployed Cloudflare Worker.</span></div>
      <div class="field span-2"><span class="field-label">Requested scopes</span><div class="scope-grid">${OAUTH_SCOPE_DETAILS.map(([scope, description]) => `<label class="scope-option"><input type="checkbox" name="scope" value="${esc(scope)}" ${scope === "identify" ? "checked" : ""}><span><strong>${esc(scope)}</strong><small>${esc(description)}</small></span></label>`).join("")}</div><span class="help">The domain listing endpoint uses the API key configured in API Access; it is not an OAuth scope.</span></div>
      <div class="form-actions span-2"><button class="button">Save OAuth settings</button><button class="button secondary" type="button" id="start-oauth" ${isOAuthAvailable ? "" : "disabled"}>Authorize with nest.rip ↗</button></div>
    </form>
    <div class="divider"></div><p class="help">After approval, nest.rip redirects back with a <code>code</code> query parameter. The Cloudflare Worker exchanges it with nest.rip's token endpoint; the access token stays in this tab only.</p>
    </div></section>`;
}

function bindSettings() {
  document.querySelectorAll("[data-settings-tab]").forEach((button) => button.addEventListener("click", () => {
    state.settingsTab = button.dataset.settingsTab;
    renderSettings();
  }));
  document.getElementById("access-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    state.origin = data.get("origin");
    state.authType = data.get("authType");
    state.oauthToken = String(data.get("oauthToken") || "").trim();
    state.apiKey = String(data.get("apiKey") || "").trim();
    state.domainApiKey = String(data.get("domainApiKey") || "").trim();
    saveConnection();
    toast(state.oauthToken || state.apiKey || state.domainApiKey ? "Connection settings saved in this browser session." : "Connection cleared.");
    go("overview");
  });
  document.getElementById("test-connection")?.addEventListener("click", async () => {
    const data = new FormData(document.getElementById("access-form"));
    const previous = {
      origin: state.origin,
      authType: state.authType,
      oauthToken: state.oauthToken,
      apiKey: state.apiKey,
      domainApiKey: state.domainApiKey,
    };
    state.origin = data.get("origin");
    state.authType = data.get("authType");
    state.oauthToken = String(data.get("oauthToken") || "").trim();
    state.apiKey = String(data.get("apiKey") || "").trim();
    state.domainApiKey = String(data.get("domainApiKey") || "").trim();
    try {
      const result = selectedAuth().authType === "bearer"
        ? await apiRequest("/oauth/userinfo")
        : await apiRequest("/files/info");
      toast(`Connection successful${result.response.status ? ` (${result.response.status})` : ""}.`);
    } catch (error) {
      toast(error.message, true);
    } finally {
      Object.assign(state, previous);
    }
  });
  document.getElementById("disconnect")?.addEventListener("click", () => {
    state.oauthToken = "";
    state.apiKey = "";
    state.domainApiKey = "";
    sessionStorage.removeItem("nestdesk.oauthToken");
    sessionStorage.removeItem("nestdesk.apiKey");
    sessionStorage.removeItem("nestdesk.credential");
    sessionStorage.removeItem("nestdesk.domainApiKey");
    sessionStorage.removeItem("nestdesk.authType");
    sessionStorage.removeItem("nestdesk.pendingOAuth");
    pendingOAuth = null;
    toast("Disconnected.");
    renderSettings();
  });
  document.getElementById("oauth-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    collectOAuthSettings(event.currentTarget);
    toast("OAuth settings are ready for this tab.");
  });
  document.getElementById("start-oauth")?.addEventListener("click", () => {
    const form = document.getElementById("oauth-form");
    if (!form.reportValidity()) return;
    collectOAuthSettings(form);
    const selectedScopes = [...form.querySelectorAll('input[name="scope"]:checked')].map((checkbox) => checkbox.value);
    const callbackState = [...crypto.getRandomValues(new Uint8Array(24))]
    .map((byte) => byte.toString(16).padStart(2, "0")).join("");
    state.redirectUri = form.elements.redirectUri.value.trim();
    sessionStorage.setItem("nestdesk.pendingOAuth", JSON.stringify({
    clientId: state.clientId,
    redirectUri: state.redirectUri,
    authorizationUrl: state.authorizationUrl,
    state: callbackState,
    }));
    const url = new URL(state.authorizationUrl);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", state.clientId);
    url.searchParams.set("redirect_uri", state.redirectUri);
    url.searchParams.set("scope", selectedScopes.join(" "));
    url.searchParams.set("state", callbackState);
    window.location.assign(url.toString());
  });
}

function collectOAuthSettings(form) {
  const data = new FormData(form);
  state.clientId = String(data.get("clientId") || "").trim();
  state.authorizationUrl = String(data.get("authorizationUrl") || "").trim();
  state.redirectUri = String(data.get("redirectUri") || "").trim();
}

function saveConnection() {
  sessionStorage.setItem("nestdesk.origin", state.origin);
  sessionStorage.setItem("nestdesk.authType", state.authType);
  if (state.oauthToken) sessionStorage.setItem("nestdesk.oauthToken", state.oauthToken);
  else sessionStorage.removeItem("nestdesk.oauthToken");
  if (state.apiKey) sessionStorage.setItem("nestdesk.apiKey", state.apiKey);
  else sessionStorage.removeItem("nestdesk.apiKey");
  sessionStorage.removeItem("nestdesk.credential");
  if (state.domainApiKey) sessionStorage.setItem("nestdesk.domainApiKey", state.domainApiKey);
  else sessionStorage.removeItem("nestdesk.domainApiKey");
  updateConnectionStatus();
}

function renderExplorer() {
  if (specLoadError) {
    pageContent.innerHTML = `${heading("API explorer", "Browse and call operations from the supplied OpenAPI file.")}${errorPanel(specLoadError)}<div style="height:14px"></div><button class="button secondary" id="retry-spec">Retry loading the spec</button>`;
    document.getElementById("retry-spec").addEventListener("click", async () => {
      specLoadError = null;
      await loadOpenApiSpec();
      renderExplorer();
    });
    return;
  }
  if (!specLoaded) {
    pageContent.innerHTML = `${heading("API explorer", "Browse and call operations from the supplied OpenAPI file.")}<div class="loading"><span class="spinner"></span>Loading nestrip-api.json…</div>`;
    return;
  }
  const endpoint = ENDPOINTS[state.explorerIndex] || ENDPOINTS[0];
  const groups = [...new Set(ENDPOINTS.map((item) => item.group))];
  const list = groups.map((group) => `<div class="nav-caption" style="padding:10px 5px 3px">${esc(group)}</div>${ENDPOINTS.map((item, index) => ({ item, index })).filter(({ item }) => item.group === group).map(({ item, index }) => `<button class="api-op ${index === state.explorerIndex ? "selected" : ""}" data-endpoint="${index}"><span class="method ${item.method}">${item.method}</span><span style="min-width:0"><span class="api-op-path">${esc(item.path)}</span><span class="api-op-desc">${esc(item.summary)}</span></span></button>`).join("")}`).join("");
  const pathFields = (endpoint.params || []).map((param) => `<div class="field"><label for="path-${esc(param)}">${esc(param)}</label><input class="input" name="path-${esc(param)}" id="path-${esc(param)}" required placeholder="${esc(param)}"></div>`).join("");
  const queryFields = Object.entries(endpoint.query || {}).map(([key, value]) => `<div class="field"><label for="query-${esc(key)}">${esc(key)}</label><input class="input" name="query-${esc(key)}" id="query-${esc(key)}" value="${esc(value)}"></div>`).join("");
  const bodyEditor = endpoint.body ? `<div class="field"><label for="explorer-body">Request body · JSON</label><textarea class="textarea" id="explorer-body" name="body">${esc(JSON.stringify(endpoint.body, null, 2))}</textarea></div>` : "";
  const uploadField = endpoint.upload ? `<div class="field"><label for="explorer-file">File</label><input class="input" id="explorer-file" type="file" required></div><div class="field"><label for="explorer-folder">Folder ID (optional)</label><input class="input" id="explorer-folder" placeholder="Folder UUID"></div>` : "";
  const result = state.explorerResult ? `<div style="margin-top:16px">${state.explorerResult.error ? errorPanel(state.explorerResult.error) : `<div class="field-label" style="margin-bottom:7px">Response · ${state.explorerResult.status}${state.explorerResult.rateLimit?.remaining != null ? ` · ${esc(state.explorerResult.rateLimit.remaining)} requests remaining` : ""}</div><pre class="code-block">${esc(JSON.stringify(state.explorerResult.data, null, 2))}</pre>`}</div>` : "";
  pageContent.innerHTML = `
    ${heading("API explorer", `Browse and call all ${ENDPOINTS.length} operations from the supplied OpenAPI spec.`, '<a class="button secondary" href="https://nest.rip/api/docs" target="_blank" rel="noopener">Open API docs ↗</a>')}
    <div class="split-layout" style="grid-template-columns:minmax(220px,.8fr) minmax(0,1.55fr)">
      ${panel("Operations", `<div class="panel-body" style="padding:8px"><div class="api-op-list">${list}</div></div>`)}
      <section class="panel"><div class="panel-header"><div><span class="method ${endpoint.method}">${endpoint.method}</span><span class="mono" style="font-size:11px">${esc(endpoint.path)}</span><p>${esc(endpoint.summary)}</p></div></div>
      <div class="panel-body"><form id="explorer-form" class="form-grid">
        ${pathFields}${queryFields}
        ${endpoint.scopes?.length ? `<div class="field span-2"><span class="field-label">Required scope</span><span><span class="badge blue">${esc(endpoint.scopes.join(" · "))}</span></span></div>` : ""}
        ${bodyEditor ? `<div class="field span-2">${bodyEditor}</div>` : ""}
        ${uploadField ? `<div class="field span-2">${uploadField}</div>` : ""}
        <div class="form-actions span-2"><button class="button" ${endpoint.confirm ? 'data-confirm-call="true"' : ""}>Send request</button><button class="button secondary" type="button" id="clear-result">Clear response</button></div>
      </form>${result}</div></section>
    </div>`;
  pageContent.querySelectorAll("[data-endpoint]").forEach((button) => button.addEventListener("click", () => {
    state.explorerIndex = Number(button.dataset.endpoint);
    state.explorerResult = null;
    renderExplorer();
  }));
  document.getElementById("explorer-form").addEventListener("submit", runExplorerRequest);
  document.getElementById("clear-result").addEventListener("click", () => { state.explorerResult = null; renderExplorer(); });
}

async function runExplorerRequest(event) {
  event.preventDefault();
  const endpoint = ENDPOINTS[state.explorerIndex];
  const form = event.currentTarget;
  const pathParams = {};
  for (const param of endpoint.params || []) pathParams[param] = form.elements[`path-${param}`].value.trim();
  let path = endpoint.path.replace(/\{([^}]+)\}/g, (_, key) => encodeURIComponent(pathParams[key] || ""));
  const query = new URLSearchParams();
  for (const key of Object.keys(endpoint.query || {})) {
    const value = String(form.elements[`query-${key}`].value || "").trim();
    if (value) query.set(key, value);
  }
  if ([...query].length) path += `?${query}`;
  if (endpoint.confirm && !window.confirm(`Are you sure you want to ${endpoint.summary.toLowerCase()}?`)) return;
  const button = form.querySelector('button[type="submit"],button:not([type="button"])');
  if (button) { button.disabled = true; button.innerHTML = '<span class="spinner"></span>Sending…'; }
  try {
    let options = { method: endpoint.method, auth: !endpoint.public };
    if (endpoint.body) {
      let payload;
      try { payload = JSON.parse(form.elements.body.value); }
      catch { throw new Error("Request body must be valid JSON."); }
      options.body = payload;
    }
    if (endpoint.form) {
      const payload = JSON.parse(form.elements.body.value);
      options.body = new URLSearchParams(Object.entries(payload).map(([key, value]) => [key, String(value)]));
      options.json = false;
    }
    if (endpoint.upload) {
      const file = form.querySelector("#explorer-file").files[0];
      if (!file) throw new Error("Choose a file to upload.");
      const payload = new FormData();
      payload.append("file", file);
      const folder = form.querySelector("#explorer-folder").value.trim();
      if (folder) payload.append("folder", folder);
      options.body = payload;
    }
    const result = await apiRequest(path, options);
    state.explorerResult = { status: result.response.status, data: result.data, rateLimit: result.rateLimit };
  } catch (error) {
    state.explorerResult = { error };
  }
  renderExplorer();
}

function openModal(title, content, onSubmit, submitLabel = "Save") {
  modal.innerHTML = `<div class="modal-header"><h2>${esc(title)}</h2><button class="modal-close" type="button" aria-label="Close">×</button></div><form class="modal-body" id="modal-form">${content}<div class="modal-footer"><button class="button secondary" type="button" data-modal-cancel>Cancel</button><button class="button" type="submit">${esc(submitLabel)}</button></div></form>`;
  modal.showModal();
  modal.querySelector(".modal-close").addEventListener("click", () => modal.close());
  modal.querySelector("[data-modal-cancel]").addEventListener("click", () => modal.close());
  modal.querySelector("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = event.currentTarget.querySelector('button[type="submit"]');
    submit.disabled = true;
    try { await onSubmit(new FormData(event.currentTarget)); }
    catch (error) { toast(error.message, true); submit.disabled = false; }
  });
}

function uploadFileWithProgress(file, folderId, onProgress) {
  const { credential, authType } = selectedAuth();
  if (!credential) return Promise.reject(new Error("Connect with an API key or OAuth token before uploading."));
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", `/api-proxy/${state.origin}/files/upload`);
    request.setRequestHeader("Authorization", authType === "bearer" ? `Bearer ${credential}` : credential);
    request.setRequestHeader("Accept", "application/json");
    request.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
    });
    request.addEventListener("load", () => {
      const text = request.responseText;
      let data = null;
      if (text) {
        try { data = JSON.parse(text); } catch { data = text; }
      }
      if (request.status < 200 || request.status >= 300) {
        const message = data && typeof data === "object"
          ? (data.message || data.error || JSON.stringify(data))
          : (data || request.statusText);
        reject(new ApiError(`${request.status} ${request.statusText}: ${message}`, request.status, data));
        return;
      }
      resolve(data);
    });
    request.addEventListener("error", () => reject(new ApiError("The upload request could not reach the Nest API.", 0)));
    const body = new FormData();
    body.append("file", file, file.name);
    if (folderId) body.append("folder", folderId);
    request.send(body);
  });
}

async function actionUpload(initialFiles = []) {
  if (!selectedAuth().credential) throw new Error("Connect with an API key or OAuth token before uploading.");
  let folders = [];
  let folderLoadError = "";
  try {
    const { data } = await apiRequest("/files/folders");
    folders = listFrom(data, ["folders", "data", "results"]);
  } catch (error) {
    folderLoadError = error.message;
  }
  const folderOptions = folders.map((folder) => `<option value="${esc(folder.id)}">${esc(folder.name || folder.slug || "Folder")}</option>`).join("");
  const queue = [...initialFiles];
  const progress = queue.map(() => ({ label: "Waiting", value: 0, success: false }));
  let uploading = false;
  openModal("Upload files", `
    <div class="dropzone upload-dropzone" id="upload-dropzone"><span class="dropzone-icon">↑</span><span><strong>Drop files here</strong><small>or browse from your device</small></span><button type="button" class="button secondary small" id="browse-upload-files">Browse files</button></div>
    <input id="upload-file" type="file" multiple hidden>
    ${folderLoadError ? notice(`Folder list unavailable: ${folderLoadError} You can still upload without choosing a folder.`, "warning", "Folder selection") : ""}
    <div class="field"><label for="upload-folder">Save to folder <span class="muted">(optional)</span></label><select id="upload-folder" class="select" name="folder"><option value="">My files</option>${folderOptions}</select></div>
    <div class="upload-queue" id="upload-queue" aria-live="polite"></div>
    <div class="upload-overall"><span id="upload-summary">Choose one or more files to begin.</span><progress id="upload-progress" max="100" value="0"></progress></div>`,
  async (data) => {
    if (!queue.length) throw new Error("Choose or drop at least one file.");
    uploading = true;
    modal.querySelectorAll(".modal-close,[data-modal-cancel],#browse-upload-files").forEach((button) => { button.disabled = true; });
    const input = modal.querySelector("#upload-file");
    input.disabled = true;
    const folderId = String(data.get("folder") || "").trim();
    let completed = progress.filter((item) => item.success).length;
    let uploadedThisAttempt = 0;
    const failures = [];
    for (let index = 0; index < queue.length; index += 1) {
      if (progress[index].success) continue;
      progress[index].label = "Uploading";
      drawUploadQueue();
      try {
        await uploadFileWithProgress(queue[index], folderId, (percent) => {
          progress[index].value = percent;
          document.getElementById("upload-progress").value = Math.round(((completed + percent / 100) / queue.length) * 100);
          document.getElementById("upload-summary").textContent = `Uploading ${index + 1} of ${queue.length} · ${percent}%`;
          drawUploadQueue();
        });
        progress[index].label = "Uploaded";
        progress[index].value = 100;
        progress[index].success = true;
        completed += 1;
        uploadedThisAttempt += 1;
      } catch (error) {
        progress[index].label = error.message;
        failures.push(error);
      }
      drawUploadQueue();
      document.getElementById("upload-progress").value = Math.round((completed / queue.length) * 100);
      document.getElementById("upload-summary").textContent = `${completed} of ${queue.length} uploaded`;
    }
    uploading = false;
    modal.querySelectorAll(".modal-close,[data-modal-cancel],#browse-upload-files").forEach((button) => { button.disabled = false; });
    input.disabled = false;
    if (failures.length) {
      throw new Error(`${uploadedThisAttempt} uploaded; ${failures.length} failed. Review the queue and submit again to retry failed files.`);
    }
    modal.close();
    toast(`Uploaded ${completed} ${completed === 1 ? "file" : "files"}.`);
    go("files");
  }, "Upload");

  const input = modal.querySelector("#upload-file");
  const dropzone = modal.querySelector("#upload-dropzone");
  const queueElement = modal.querySelector("#upload-queue");
  function drawUploadQueue() {
    queueElement.innerHTML = queue.map((file, index) => `
      <div class="upload-item ${progress[index].success ? "complete" : progress[index].label !== "Waiting" && progress[index].label !== "Uploading" ? "failed" : ""}">
        <span class="upload-item-icon">▤</span><span class="upload-item-name"><strong>${esc(file.name)}</strong><small>${esc(formatBytes(file.size))}</small></span>
        <span class="upload-item-status">${esc(progress[index].label)}</span>
        ${!uploading ? `<button type="button" class="button ghost small" data-remove-upload="${index}" aria-label="Remove ${esc(file.name)} from upload queue">×</button>` : ""}
      </div>`).join("");
    queueElement.querySelectorAll("[data-remove-upload]").forEach((button) => button.addEventListener("click", () => {
      const index = Number(button.dataset.removeUpload);
      queue.splice(index, 1);
      progress.splice(index, 1);
      drawUploadQueue();
      document.getElementById("upload-summary").textContent = queue.length ? `${queue.length} files ready` : "Choose one or more files to begin.";
      document.getElementById("upload-progress").value = 0;
    }));
  }
  function addFiles(fileList) {
    const additions = [...fileList];
    for (const file of additions) {
      if (queue.some((queued) => queued.name === file.name && queued.size === file.size && queued.lastModified === file.lastModified)) continue;
      queue.push(file);
      progress.push({ label: "Waiting", value: 0, success: false });
    }
    drawUploadQueue();
    document.getElementById("upload-summary").textContent = queue.length ? `${queue.length} files ready` : "Choose one or more files to begin.";
  }
  if (initialFiles.length) addFiles(initialFiles);
  input.addEventListener("change", () => {
    addFiles(input.files);
    input.value = "";
  });
  modal.querySelector("#browse-upload-files").addEventListener("click", () => input.click());
  dropzone.addEventListener("dragover", (event) => { event.preventDefault(); dropzone.classList.add("dragging"); });
  dropzone.addEventListener("dragleave", (event) => { if (!dropzone.contains(event.relatedTarget)) dropzone.classList.remove("dragging"); });
  dropzone.addEventListener("drop", (event) => {
    event.preventDefault();
    dropzone.classList.remove("dragging");
    if (!uploading && event.dataTransfer?.files.length) addFiles(event.dataTransfer.files);
  });
  const preventUploadCancel = (event) => { if (uploading) event.preventDefault(); };
  const removeUploadCancelGuard = () => modal.removeEventListener("cancel", preventUploadCancel);
  modal.addEventListener("cancel", preventUploadCancel);
  modal.addEventListener("close", removeUploadCancelGuard, { once: true });
}

function actionShort() {
  openModal("Create a short link", `
    <div class="field"><label for="short-url">Destination URL</label><input id="short-url" class="input" name="url" type="url" placeholder="https://example.com/page" required></div>
    <div class="field"><label for="short-custom">Custom code <span class="muted">(optional)</span></label><input id="short-custom" class="input" name="custom" placeholder="my-custom-link"><span class="help">Custom codes may require a Plus account. Standard links use nest.rip with the normal link type.</span></div>`,
  async (data) => {
    const body = {
      url: String(data.get("url")).trim(),
      domain: "nest.rip",
      subDomain: "",
      embedType: "Target",
      urlType: "Normal",
      length: 5,
      password: "",
    };
    const identifier = String(data.get("custom") || "").trim();
    if (identifier) body.identifier = identifier;
    await apiRequest("/shorts", { method: "PUT", body });
    modal.close();
    toast("Short link created.");
    go("shorts");
  }, "Create link");
}

function actionFolder(name = "", color = "", id = "") {
  const editing = Boolean(id);
  openModal(editing ? "Edit folder" : "Create a folder", `
    <div class="field"><label for="folder-name">Folder name</label><input id="folder-name" class="input" name="name" value="${esc(name)}" required maxlength="80"></div>
    <div class="field"><label for="folder-color">Folder color <span class="muted">(optional)</span></label><input id="folder-color" class="input" name="color" value="${esc(color)}" placeholder="#438df5"></div>`,
  async (data) => {
    const body = { name: String(data.get("name")).trim() };
    if (String(data.get("color") || "").trim()) body.color = String(data.get("color")).trim();
    await apiRequest(editing ? `/files/folders/${encodeURIComponent(id)}` : "/files/folders", { method: editing ? "PATCH" : "PUT", body });
    modal.close();
    toast(editing ? "Folder updated." : "Folder created.");
    go("folders");
  }, editing ? "Save changes" : "Create folder");
}

function actionAlias(alias = "", forwardTo = "", id = "") {
  const editing = Boolean(id);
  openModal(editing ? "Edit email alias" : "Create an email alias", `
    <div class="field"><label for="alias-name">Alias</label><input id="alias-name" class="input" name="alias" value="${esc(alias)}" placeholder="hello" required></div>
    <div class="field"><label for="alias-forward">Forward to</label><input id="alias-forward" class="input" name="forwardTo" type="email" value="${esc(forwardTo)}" placeholder="you@example.com" required></div>`,
  async (data) => {
    const body = { alias: String(data.get("alias")).trim(), forwardTo: String(data.get("forwardTo")).trim() };
    await apiRequest(editing ? `/email/aliases/${encodeURIComponent(id)}` : "/email/aliases", { method: editing ? "PATCH" : "PUT", body });
    modal.close();
    toast(editing ? "Alias updated." : "Alias created.");
    go("email");
  }, editing ? "Save changes" : "Create alias");
}

async function deleteResource(path, label, page) {
  if (!window.confirm(`Delete this ${label}? This action cannot be undone.`)) return;
  try {
    await apiRequest(path, { method: "DELETE" });
    toast(`${label[0].toUpperCase()}${label.slice(1)} deleted.`);
    go(page);
  } catch (error) { toast(error.message, true); }
}

async function viewDetails(path, title) {
  try {
    const { data } = await apiRequest(path);
    openModal(title, `<pre class="code-block">${esc(JSON.stringify(data, null, 2))}</pre>`, async () => modal.close(), "Done");
    modal.querySelector('button[type="submit"]').addEventListener("click", (event) => { event.preventDefault(); modal.close(); });
  } catch (error) { toast(error.message, true); }
}

function viewShortDetails(short) {
  const url = shortLinkUrl(short);
  const fields = [
    ["Short URL", url],
    ["Identifier", short.identifier || short.short || short.shortUrl],
    ["Destination", short.target || short.url],
    ["Unique views", short.uniqueViews ?? short.views],
    ["Created", short.created_at || short.createdAt ? formatDate(short.created_at || short.createdAt) : null],
    ["Domain", short.domain],
    ["Subdomain", short.subDomain || short.subdomain],
    ["URL type", short.urlType],
    ["Embed type", short.embedType],
  ].filter(([, value]) => value != null && value !== "");
  const rows = fields.map(([label, value]) => {
    const content = label === "Short URL" && url
      ? `<a class="link" href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a>`
      : esc(value);
    return `<tr><th scope="row">${esc(label)}</th><td>${content}</td></tr>`;
  }).join("");
  openModal("Short-link details", `<div class="table-wrap"><table><tbody>${rows}</tbody></table></div>`, async () => modal.close(), "Done");
}

function fileFolderMembership(file, folderId, folderName) {
  const folderIdMatches = file.folder != null && String(file.folder) === String(folderId);
  const folderNameMatches = file.folderName != null && String(file.folderName).toLowerCase() === String(folderName).toLowerCase();
  if (folderIdMatches || folderNameMatches) return true;
  if (Object.prototype.hasOwnProperty.call(file, "folder") || Object.prototype.hasOwnProperty.call(file, "folderName")) return false;
  return null;
}

async function actionFolderFiles(folderId, folderName = "Folder") {
  let mode = "add";
  let page = 1;
  let totalPages = 1;
  let searchTimer = null;
  let loadSequence = 0;
  let currentFiles = [];
  let query = "";
  const selectedIds = new Set();
  openModal(`Manage files · ${folderName}`, `
    <div class="folder-picker">
      <div class="folder-picker-toolbar">
        <div class="folder-mode-toggle" role="group" aria-label="Folder file action">
          <button type="button" class="button small active" data-folder-mode="add">Add files</button>
          <button type="button" class="button secondary small" data-folder-mode="remove">Remove files</button>
        </div>
        <input id="folder-file-search" class="input" type="search" placeholder="Search your files…" aria-label="Search files">
      </div>
      <div class="folder-picker-summary"><span id="folder-selected-count">0 selected</span><button type="button" class="button ghost small" id="folder-select-page">Select visible</button></div>
      <div class="folder-picker-list" id="folder-file-list"><div class="loading">Loading your files…</div></div>
      <div class="folder-picker-pagination"><button type="button" class="button secondary small" id="folder-file-prev" disabled>← Previous</button><span id="folder-file-page">Page 1 of 1</span><button type="button" class="button secondary small" id="folder-file-next" disabled>Next →</button></div>
    </div>`,
  async () => {
    if (!selectedIds.size) throw new Error("Select at least one file first.");
    await apiRequest(`/files/folders/${encodeURIComponent(folderId)}/${mode}`, {
      method: "POST",
      body: { fileIds: [...selectedIds] },
    });
    modal.close();
    toast(`${mode === "add" ? "Added" : "Removed"} ${selectedIds.size} ${selectedIds.size === 1 ? "file" : "files"} ${mode === "add" ? "to" : "from"} ${folderName}.`);
    go("folders");
  }, "Add selected files");

  const listElement = modal.querySelector("#folder-file-list");
  const searchInput = modal.querySelector("#folder-file-search");
  const submitButton = modal.querySelector('button[type="submit"]');
  function updateSelectionSummary() {
    document.getElementById("folder-selected-count").textContent = `${selectedIds.size} selected`;
    submitButton.textContent = `${mode === "add" ? "Add" : "Remove"} ${selectedIds.size || "selected"} ${selectedIds.size === 1 ? "file" : "files"}`;
  }
  function renderFileChoices() {
    const visibleFiles = currentFiles.filter((file) => {
      const membership = fileFolderMembership(file, folderId, folderName);
      return mode === "add" ? membership !== true : membership !== false;
    });
    if (!visibleFiles.length) {
      listElement.innerHTML = emptyState(mode === "add" ? "No files to add" : "No files to remove", mode === "add" ? "No unassigned files were found on this page." : "No files in this folder were found on this page.", "▤");
    } else {
      listElement.innerHTML = visibleFiles.map((file) => {
        const id = String(file.id);
        const membership = fileFolderMembership(file, folderId, folderName);
        const status = membership === true ? "In this folder" : membership === false ? "In another folder" : "Folder status unknown";
        const badgeClass = membership === true ? "green" : membership === false ? "" : "orange";
        return `<label class="folder-file-option"><input type="checkbox" data-folder-file="${esc(id)}" ${selectedIds.has(id) ? "checked" : ""}><span class="folder-file-name"><strong>${esc(fileName(file))}</strong><small>${esc(formatBytes(file.size))} · ${esc(fileMimeType(file) || "File")}</small></span><span class="badge ${badgeClass}">${status}</span></label>`;
      }).join("");
    }
    listElement.querySelectorAll("[data-folder-file]").forEach((checkbox) => checkbox.addEventListener("change", () => {
      if (checkbox.checked) selectedIds.add(checkbox.dataset.folderFile);
      else selectedIds.delete(checkbox.dataset.folderFile);
      updateSelectionSummary();
    }));
    document.getElementById("folder-file-page").textContent = `Page ${page} of ${totalPages}`;
    document.getElementById("folder-file-prev").disabled = page <= 1;
    document.getElementById("folder-file-next").disabled = page >= totalPages;
    updateSelectionSummary();
  }
  async function loadFiles() {
    if (!modal.open) return;
    const sequence = ++loadSequence;
    listElement.innerHTML = '<div class="loading"><span class="spinner"></span>Loading files…</div>';
    try {
      const params = new URLSearchParams({
        page: String(page),
        limit: "100",
        sortColumn: "filename",
        sortDirection: "asc",
      });
      if (query) params.set("search", query);
      const { data } = await apiRequest(`/files?${params}`);
      if (sequence !== loadSequence || !modal.open) return;
      currentFiles = listFrom(data, ["files", "uploads", "data", "results"]);
      const total = data?.total ?? data?.totalUploads ?? data?.totalFiles ?? currentFiles.length;
      totalPages = Math.max(1, data?.totalPages ?? Math.ceil(total / 100));
      renderFileChoices();
    } catch (error) {
      if (sequence !== loadSequence || !modal.open) return;
      listElement.innerHTML = `${errorPanel(error)}<button type="button" class="button secondary small" id="retry-folder-files">Retry</button>`;
      document.getElementById("retry-folder-files").addEventListener("click", loadFiles);
    }
  }
  searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      query = searchInput.value.trim();
      page = 1;
      loadFiles();
    }, 250);
  });
  modal.querySelectorAll("[data-folder-mode]").forEach((button) => button.addEventListener("click", () => {
    mode = button.dataset.folderMode;
    selectedIds.clear();
    modal.querySelectorAll("[data-folder-mode]").forEach((item) => {
      const selected = item.dataset.folderMode === mode;
      item.classList.toggle("active", selected);
      item.classList.toggle("secondary", !selected);
    });
    renderFileChoices();
  }));
  document.getElementById("folder-select-page").addEventListener("click", () => {
    currentFiles.filter((file) => {
      const membership = fileFolderMembership(file, folderId, folderName);
      return mode === "add" ? membership !== true : membership !== false;
    }).forEach((file) => selectedIds.add(String(file.id)));
    renderFileChoices();
  });
  document.getElementById("folder-file-prev").addEventListener("click", () => { page -= 1; loadFiles(); });
  document.getElementById("folder-file-next").addEventListener("click", () => { page += 1; loadFiles(); });
  await loadFiles();
}

async function actionAddFilesToFolder(ids, query, page, sortColumn, showPastes) {
  if (!ids.length) throw new Error("Select files before choosing a folder.");
  const { data } = await apiRequest("/files/folders");
  const folders = listFrom(data, ["folders", "data", "results"]);
  if (!folders.length) throw new Error("Create a folder before adding files to it.");
  const options = folders.map((folder) => `<option value="${esc(folder.id)}">${esc(folder.name || folder.slug || "Folder")}</option>`).join("");
  openModal("Add selected files to a folder", `
    <p class="subtitle">Add ${ids.length} selected ${ids.length === 1 ? "file" : "files"} to:</p>
    <div class="field"><label for="target-folder">Destination folder</label><select id="target-folder" class="select" name="folderId" required>${options}</select></div>`,
  async (formData) => {
    const folderId = String(formData.get("folderId") || "");
    if (!folderId) throw new Error("Choose a destination folder.");
    await apiRequest(`/files/folders/${encodeURIComponent(folderId)}/add`, { method: "POST", body: { fileIds: ids } });
    modal.close();
    state.selectedFileIds.clear();
    toast(`Added ${ids.length} ${ids.length === 1 ? "file" : "files"} to the folder.`);
    renderFiles(query, page, sortColumn, showPastes);
  }, "Add files");
}

function bindCommon() {
  pageContent.querySelectorAll(".button[data-page]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.preventDefault();
      go(button.dataset.page);
    });
  });
  document.querySelectorAll("[data-open-settings],#open-settings").forEach((button) => button.addEventListener("click", () => go("settings")));
  document.querySelectorAll("[data-reload]").forEach((button) => button.addEventListener("click", () => renderPage()));
  document.querySelectorAll("[data-action]").forEach((button) => button.addEventListener("click", () => {
    const action = button.dataset.action;
    if (action === "upload") actionUpload().catch((error) => toast(error.message, true));
    if (action === "short") actionShort();
    if (action === "folder") actionFolder();
    if (action === "alias") actionAlias();
  }));
  document.querySelectorAll("[data-copy]").forEach((button) => button.addEventListener("click", async () => {
    const value = button.dataset.copy;
    if (!value) return toast("No URL is available to copy.", true);
    try { await navigator.clipboard.writeText(value); toast("Copied to clipboard."); }
    catch { toast("Clipboard access was denied by the browser.", true); }
  }));
  document.querySelectorAll("[data-file-info]").forEach((button) => button.addEventListener("click", () => viewDetails(`/files/info/${encodeURIComponent(button.dataset.fileInfo)}`, "File details")));
  document.querySelectorAll("[data-delete-file]").forEach((button) => button.addEventListener("click", () => deleteResource(`/files/${encodeURIComponent(button.dataset.deleteFile)}`, "file", "files")));
  document.querySelectorAll("[data-delete-short]").forEach((button) => button.addEventListener("click", () => deleteResource(`/shorts/${encodeURIComponent(button.dataset.deleteShort)}`, "short link", "shorts")));
  document.querySelectorAll("[data-short-info]").forEach((button) => button.addEventListener("click", () => {
    const short = shortDetailsById.get(button.dataset.shortInfo);
    if (!short) return toast("Short-link details are unavailable. Refresh the list and try again.", true);
    viewShortDetails(short);
  }));
  document.querySelectorAll("[data-delete-folder]").forEach((button) => button.addEventListener("click", () => deleteResource(`/files/folders/${encodeURIComponent(button.dataset.deleteFolder)}`, "folder", "folders")));
  document.querySelectorAll("[data-edit-folder]").forEach((button) => button.addEventListener("click", () => actionFolder(button.dataset.folderName, button.dataset.folderColor, button.dataset.editFolder)));
  document.querySelectorAll("[data-folder-files]").forEach((button) => button.addEventListener("click", () => {
    actionFolderFiles(button.dataset.folderFiles, button.dataset.folderName).catch((error) => toast(error.message, true));
  }));
  document.querySelectorAll("[data-delete-alias]").forEach((button) => button.addEventListener("click", () => deleteResource(`/email/aliases/${encodeURIComponent(button.dataset.deleteAlias)}`, "email alias", "email")));
  document.querySelectorAll("[data-edit-alias]").forEach((button) => button.addEventListener("click", () => actionAlias(button.dataset.alias, button.dataset.forward, button.dataset.editAlias)));
}

function processOAuthCallback() {
  const current = new URL(window.location.href);
  const code = current.searchParams.get("code");
  const oauthError = current.searchParams.get("error");
  if (oauthError) {
    sessionStorage.removeItem("nestdesk.pendingOAuth");
    pendingOAuth = null;
    toast(`OAuth authorization failed: ${current.searchParams.get("error_description") || oauthError}`, true);
    current.searchParams.delete("error");
    current.searchParams.delete("error_description");
    current.searchParams.delete("state");
    window.history.replaceState({}, "", current.toString());
    return true;
  }
  if (!code) return false;
  const returnedState = current.searchParams.get("state");
  current.searchParams.delete("code");
  current.searchParams.delete("state");
  window.history.replaceState({}, "", current.toString());
  if (!pendingOAuth || !returnedState || returnedState !== pendingOAuth.state) {
    sessionStorage.removeItem("nestdesk.pendingOAuth");
    pendingOAuth = null;
    go("settings");
    toast("OAuth state could not be verified. Start authorization again from connection settings.", true);
    return true;
  }
  state.clientId = pendingOAuth.clientId;
  state.authorizationUrl = pendingOAuth.authorizationUrl;
  state.redirectUri = pendingOAuth.redirectUri;
  go("overview");
  exchangeOAuthCode(code).catch((error) => toast(error.message, true));
  return true;
}

async function exchangeOAuthCode(code) {
  try {
    const response = await fetch("/oauth/exchange", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: state.clientId,
        code,
        redirect_uri: state.redirectUri,
      }),
    });
    const text = await response.text();
    let data;
    try { data = text ? JSON.parse(text) : null; }
    catch { data = text; }
    if (!response.ok) {
      const message = data && typeof data === "object" ? (data.message || data.error || JSON.stringify(data)) : data;
      throw new ApiError(`${response.status} ${response.statusText}: ${message}`, response.status, data);
    }
    if (!data?.access_token) throw new ApiError("Token exchange response did not contain an access_token.", 0, data);
    state.authType = "bearer";
    state.oauthToken = data.access_token;
    saveConnection();
    toast("OAuth connected. Access token is stored for this browser session.");
    go("overview");
  } finally {
    state.clientId = "";
    sessionStorage.removeItem("nestdesk.pendingOAuth");
    pendingOAuth = null;
  }
}

document.addEventListener("click", (event) => {
  const pageButton = event.target.closest("[data-page]");
  if (pageButton && !pageButton.classList.contains("nav-item") && !pageButton.classList.contains("brand") && !pageButton.matches(".button")) {
    event.preventDefault();
    go(pageButton.dataset.page);
  }
});
document.querySelectorAll(".nav-item[data-page],.brand[data-page]").forEach((button) => button.addEventListener("click", (event) => {
  event.preventDefault();
  go(button.dataset.page);
}));
document.getElementById("open-settings").addEventListener("click", () => go("settings"));
modal.addEventListener("click", (event) => {
  if (event.target === modal) modal.close();
});

updateConnectionStatus();
if (!processOAuthCallback()) go("overview");
loadOpenApiSpec().then(() => {
  if (state.page === "explorer") renderExplorer();
});
