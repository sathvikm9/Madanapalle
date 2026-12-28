// Saves the public alerts status to the repo's alerts-data branch, which the Alerts tab reads.
// Uses a fine-grained GitHub token limited to this one repository's contents.

const API = "https://api.github.com";

export class Publisher {
  constructor({ token, repo, branch = "alerts-data", path = "alerts/state.json", fetchImpl = fetch, log = console }) {
    this.token = token;
    this.repo = repo;
    this.branch = branch;
    this.path = path;
    this.fetch = (...args) => fetchImpl(...args); // see telegram.js
    this.log = log;
    this.lastBody = null;
    this.lastAt = 0;
    this.sha = null;
  }

  get enabled() { return Boolean(this.token && this.repo); }

  async request(method, url, body) {
    const response = await this.fetch(`${API}${url}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "mpl-alerts-checker",
        ...(body ? { "content-type": "application/json" } : {})
      },
      body: body ? JSON.stringify(body) : undefined
    });
    const data = await response.json().catch(() => ({}));
    return { status: response.status, data };
  }

  async ensureBranch() {
    const ref = await this.request("GET", `/repos/${this.repo}/git/ref/heads/${this.branch}`);
    if (ref.status === 200) return;
    if (ref.status !== 404) throw new Error(`GitHub branch check failed: ${ref.status}`);
    // A separate history with only the alerts data, so it never mixes with the app's code.
    const tree = await this.request("POST", `/repos/${this.repo}/git/trees`, {
      tree: [{ path: "README.md", mode: "100644", type: "blob", content: "Data written by services/alerts-checker for the dashboard's Alerts tab.\n" }]
    });
    if (tree.status !== 201) throw new Error(`GitHub tree create failed: ${tree.status}`);
    const commit = await this.request("POST", `/repos/${this.repo}/git/commits`, { message: "Start alerts data", tree: tree.data.sha, parents: [] });
    if (commit.status !== 201) throw new Error(`GitHub commit create failed: ${commit.status}`);
    const created = await this.request("POST", `/repos/${this.repo}/git/refs`, { ref: `refs/heads/${this.branch}`, sha: commit.data.sha });
    if (created.status !== 201 && created.status !== 422) throw new Error(`GitHub branch create failed: ${created.status}`);
  }

  // Publishes when the content changed, or at least every `heartbeatMs` so the tab shows fresh health.
  async publish(snapshot, { heartbeatMs = 30 * 60_000, force = false } = {}) {
    if (!this.enabled) return false;
    const body = stableKey(snapshot);
    if (!force && body === this.lastBody && Date.now() - this.lastAt < heartbeatMs) return false;
    await this.ensureBranch();
    const url = `/repos/${this.repo}/contents/${this.path}`;
    if (!this.sha) {
      const current = await this.request("GET", `${url}?ref=${this.branch}`);
      if (current.status === 200) this.sha = current.data.sha;
    }
    const content = base64(`${JSON.stringify(snapshot, null, 1)}\n`);
    let result = await this.request("PUT", url, { message: "Update alerts status", content, branch: this.branch, ...(this.sha ? { sha: this.sha } : {}) });
    if (result.status === 409 || result.status === 422) {
      const current = await this.request("GET", `${url}?ref=${this.branch}`);
      this.sha = current.status === 200 ? current.data.sha : null;
      result = await this.request("PUT", url, { message: "Update alerts status", content, branch: this.branch, ...(this.sha ? { sha: this.sha } : {}) });
    }
    if (result.status !== 200 && result.status !== 201) throw new Error(`GitHub publish failed: ${result.status} ${result.data?.message || ""}`.trim());
    this.sha = result.data?.content?.sha || null;
    this.lastBody = body;
    this.lastAt = Date.now();
    return true;
  }
}

// Timestamps that change on every check don't count as a change; they go out with the next
// real change or the regular heartbeat publish.
export function stableKey(snapshot) {
  return JSON.stringify(snapshot, (key, value) =>
    ["generatedAt", "cityCheckedAt", "lastOkAt", "lastSeenAt", "lastErrorAt", "schedule"].includes(key) ? undefined : value);
}

// UTF-8 text to base64, in Node and in Cloudflare Workers alike.
export function base64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
