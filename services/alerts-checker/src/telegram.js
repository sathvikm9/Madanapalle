// Telegram Bot API over long polling: no public web address or webhook needed on the server.

export function parseCommand(text) {
  const raw = String(text || "").trim();
  if (!raw) return { command: "none" };
  const match = raw.match(/^\/([a-z]+)(?:@\w+)?\s*([\s\S]*)$/i);
  if (!match) return { command: "watch", arg: raw };
  const command = match[1].toLowerCase();
  const arg = match[2].trim();
  const aliases = { start: "help", add: "watch", track: "watch", remove: "stop", delete: "stop", watches: "list", health: "status" };
  return { command: aliases[command] || command, arg };
}

export class Telegram {
  constructor({ token, alertChatIds = [], allowedChatIds = [], fetchImpl = fetch, log = console }) {
    this.token = token;
    this.alertChatIds = alertChatIds.map(String);
    this.allowedChatIds = new Set([...allowedChatIds, ...alertChatIds].map(String));
    // Called through a wrapper: Cloudflare Workers reject fetch called as a method of another object.
    this.fetch = (...args) => fetchImpl(...args);
    this.log = log;
  }

  get enabled() { return Boolean(this.token); }

  isAllowed(chatId) { return this.allowedChatIds.has(String(chatId)); }

  async call(method, body, timeoutMs = 15_000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error(`Telegram ${method} failed: ${response.status} ${data.description || ""}`.trim());
      return data.result;
    } finally {
      clearTimeout(timer);
    }
  }

  // `buttons`: [{ text, url }], shown under the message as link buttons that open in the browser.
  async send(chatId, text, { buttons = [] } = {}) {
    if (!this.enabled) return false;
    const parts = chunks(text);
    for (const [index, chunk] of parts.entries()) {
      const markup = index === parts.length - 1 && buttons.length ? { reply_markup: { inline_keyboard: buttons.map((button) => [{ text: button.text, url: button.url }]) } } : {};
      await this.call("sendMessage", { chat_id: chatId, text: chunk, disable_web_page_preview: true, ...markup });
    }
    return true;
  }

  // Sends to every alert chat; one failing chat never stops the others.
  async broadcast(text, options = {}) {
    let sent = 0;
    for (const chatId of this.alertChatIds) {
      try { if (await this.send(chatId, text, options)) sent += 1; }
      catch (error) { this.log.error(`alert to ${chatId} failed: ${error.message}`); }
    }
    return sent;
  }

  // The command menu Telegram shows when you type "/".
  async setCommands() {
    return this.call("setMyCommands", { commands: [
      { command: "list", description: "Movies you're watching" },
      { command: "stop", description: "Stop watching: /stop 2" },
      { command: "status", description: "Checker health" },
      { command: "check", description: "Check all 6 theatres now" },
      { command: "help", description: "How to use this bot" }
    ] });
  }

  async updates(offset, waitSeconds = 25) {
    return this.call("getUpdates", { offset, timeout: waitSeconds, allowed_updates: ["message"] }, (waitSeconds + 10) * 1000);
  }
}

function chunks(text, size = 3900) {
  const out = [];
  let rest = String(text);
  while (rest.length > size) {
    const cut = rest.lastIndexOf("\n", size) > size / 2 ? rest.lastIndexOf("\n", size) : size;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  out.push(rest);
  return out;
}
