import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AppContext } from "../context.js";
import { createMainKeyboard } from "../keyboards.js";
import { settingsFor } from "../domain/settings.js";
import { reply } from "../ui/reply.js";
import type { ChatId } from "../types.js";

/**
 * Google account management for the AGY CLI.
 *
 * AGY keeps a single OAuth token in the system keyring (service=gemini, username=antigravity).
 * We never touch OAuth ourselves: `/login` drives `agy login --no-browser`, then snapshots the
 * resulting keyring entry into a private accounts file so `/switchacc` can restore it later.
 */

const HELPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/keyring_helper.py");
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;

interface SavedAccount {
  email: string;
  blob: string;
  savedAt: string;
}

interface AccountsFile {
  accounts: SavedAccount[];
}

interface PendingLogin {
  proc: ChildProcessWithoutNullStreams;
  timer: NodeJS.Timeout;
  codeSent: boolean;
}

const pendingLogins = new Map<string, PendingLogin>();

function accountsPath(context: AppContext): string {
  return path.join(path.dirname(context.config.stateFile), "accounts.json");
}

function loadAccounts(context: AppContext): AccountsFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(accountsPath(context), "utf8")) as AccountsFile;
    return { accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [] };
  } catch {
    return { accounts: [] };
  }
}

function saveAccounts(context: AppContext, data: AccountsFile): void {
  const file = accountsPath(context);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function keyring(action: "lookup" | "store" | "clear", input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = execFile("python3", [HELPER, action], { timeout: 15_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as NodeJS.ErrnoException).code === "number" ? ((error as unknown as { code: number }).code) : 1) : 0;
      if (error && (error as NodeJS.ErrnoException).code === "ENOENT") return reject(error);
      resolve({ code, stdout, stderr });
    });
    if (input !== undefined) proc.stdin?.end(input);
    else proc.stdin?.end();
  });
}

function runAgy(context: AppContext, args: string[], timeoutMs = 20_000): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile(context.config.agy.bin, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, out: `${stdout}${stderr}`.trim() });
    });
  });
}

async function currentEmail(context: AppContext): Promise<string | null> {
  const status = await runAgy(context, ["login", "--status"]);
  if (!status.ok) return null;
  return /Signed in as (\S+)/.exec(status.out)?.[1] ?? null;
}

function blobEmail(blob: string): string | null {
  try {
    const parsed = JSON.parse(blob) as { id_token_email?: string };
    return parsed.id_token_email || null;
  } catch {
    return null;
  }
}

function validBlob(blob: string): boolean {
  try {
    const parsed = JSON.parse(blob) as { token?: { refresh_token?: string } };
    return Boolean(parsed.token?.refresh_token);
  } catch {
    return false;
  }
}

/** Copies the live keyring entry into accounts.json (add or refresh by e-mail). Returns the e-mail, or null. */
async function snapshotCurrent(context: AppContext): Promise<string | null> {
  const found = await keyring("lookup");
  if (found.code !== 0 || !validBlob(found.stdout)) return null;
  const email = blobEmail(found.stdout) || (await currentEmail(context));
  if (!email) return null;
  const data = loadAccounts(context);
  const entry: SavedAccount = { email, blob: found.stdout, savedAt: new Date().toISOString() };
  const index = data.accounts.findIndex((a) => a.email === email);
  if (index >= 0) data.accounts[index] = entry;
  else data.accounts.push(entry);
  saveAccounts(context, data);
  return email;
}

function busy(context: AppContext): boolean {
  return context.queue.activeCount() > 0;
}

async function say(context: AppContext, chatId: ChatId, text: string): Promise<void> {
  await reply(context, chatId, text, createMainKeyboard(settingsFor(context, chatId)));
}

export async function handleAccountsCommand(context: AppContext, chatId: ChatId): Promise<void> {
  await snapshotCurrent(context).catch(() => null);
  const current = await currentEmail(context);
  const { accounts } = loadAccounts(context);
  const lines = accounts.map((a, i) => `${i + 1}. ${a.email}${a.email === current ? "  ← active" : ""}`);
  await say(
    context,
    chatId,
    [
      `Active account: ${current ?? "not signed in"}`,
      "",
      accounts.length ? lines.join("\n") : "No saved accounts yet.",
      "",
      "/login – add another Google account",
      "/switchacc N – switch to saved account N",
      "/delacc N – forget saved account N",
      "/logout – sign out of AGY",
    ].join("\n")
  );
}

export async function handleLoginCommand(context: AppContext, chatId: ChatId): Promise<void> {
  const key = String(chatId);
  if (pendingLogins.has(key)) {
    await say(context, chatId, "A login is already in progress. Send /logincode <code or callback URL>, or /logincode cancel.");
    return;
  }
  if (busy(context)) {
    await say(context, chatId, "An AGY job is running. Wait for it to finish (or /cancel) before changing account.");
    return;
  }
  // Keep the current account restorable before the keyring entry gets replaced.
  await snapshotCurrent(context).catch(() => null);

  const proc = spawn(context.config.agy.bin, ["login", "--no-browser"], { stdio: ["pipe", "pipe", "pipe"] });
  let output = "";
  let urlSent = false;
  const timer = setTimeout(() => {
    proc.kill("SIGTERM");
  }, LOGIN_TIMEOUT_MS);
  pendingLogins.set(key, { proc, timer, codeSent: false });

  const onData = (chunk: Buffer): void => {
    output += chunk.toString("utf8");
    const url = /https:\/\/accounts\.google\.com\/\S+/.exec(output)?.[0];
    if (url && !urlSent) {
      urlSent = true;
      void say(
        context,
        chatId,
        `1. Open this link and sign in with the Google account you want:\n\n${url}\n\n2. Copy the authorization code (or the full URL you are redirected to) and send:\n/logincode <code>\n\n(expires in 10 minutes)`
      );
    }
  };
  proc.stdout.on("data", onData);
  proc.stderr.on("data", onData);
  proc.on("error", (error) => {
    clearTimeout(timer);
    pendingLogins.delete(key);
    void say(context, chatId, `Could not start agy login: ${error.message}`);
  });
  proc.on("close", (code) => {
    clearTimeout(timer);
    const pending = pendingLogins.get(key);
    pendingLogins.delete(key);
    void (async () => {
      if (code === 0) {
        const email = (await snapshotCurrent(context).catch(() => null)) || (await currentEmail(context));
        await say(context, chatId, `✅ Signed in as ${email ?? "unknown"}. The account is saved (see /accounts).`);
      } else if (pending?.codeSent) {
        await say(context, chatId, `❌ Login failed:\n${output.split("\n").filter(Boolean).slice(-3).join("\n")}`);
      } else {
        await say(context, chatId, "Login cancelled or timed out. Your previous account is still active.");
      }
    })();
  });
}

export async function handleLoginCodeCommand(context: AppContext, chatId: ChatId, messageId: number | undefined, args: string[]): Promise<void> {
  const key = String(chatId);
  const pending = pendingLogins.get(key);
  // The code is a credential: remove it from the chat history right away.
  if (messageId !== undefined) void context.telegram.deleteMessage(chatId, messageId).catch(() => undefined);
  if (!pending) {
    await say(context, chatId, "No login in progress. Start with /login.");
    return;
  }
  const value = args.join(" ").trim();
  if (!value || value.toLowerCase() === "cancel") {
    pending.proc.kill("SIGTERM");
    return;
  }
  pending.codeSent = true;
  pending.proc.stdin.write(`${value}\n`);
}

export async function handleSwitchAccountCommand(context: AppContext, chatId: ChatId, args: string[]): Promise<void> {
  if (busy(context)) {
    await say(context, chatId, "An AGY job is running. Wait for it to finish (or /cancel) before switching account.");
    return;
  }
  await snapshotCurrent(context).catch(() => null);
  const { accounts } = loadAccounts(context);
  const target = args[0] ? (/^\d+$/.test(args[0]) ? accounts[Number(args[0]) - 1] : accounts.find((a) => a.email.toLowerCase() === args[0].toLowerCase())) : undefined;
  if (!target) {
    await say(context, chatId, "Usage: /switchacc N (see /accounts).");
    return;
  }
  const stored = await keyring("store", target.blob);
  if (stored.code !== 0) {
    await say(context, chatId, `❌ Could not write the keyring: ${stored.stderr.trim() || `exit ${stored.code}`}`);
    return;
  }
  const email = await currentEmail(context);
  if (email === target.email) {
    await say(context, chatId, `✅ Switched to ${email}.\nNote: a running Antigravity IDE may need a restart to pick up the new account.`);
  } else {
    await say(context, chatId, `⚠️ Keyring updated but AGY reports: ${email ?? "not signed in"} (expected ${target.email}). The saved token may have expired – use /login again.`);
  }
}

export async function handleDeleteAccountCommand(context: AppContext, chatId: ChatId, args: string[]): Promise<void> {
  const data = loadAccounts(context);
  const index = /^\d+$/.test(args[0] ?? "") ? Number(args[0]) - 1 : -1;
  const target = data.accounts[index];
  if (!target) {
    await say(context, chatId, "Usage: /delacc N (see /accounts).");
    return;
  }
  data.accounts.splice(index, 1);
  saveAccounts(context, data);
  await say(context, chatId, `Removed saved account ${target.email}. (It stays signed in if it is the active one – use /logout to sign out.)`);
}

export async function handleLogoutCommand(context: AppContext, chatId: ChatId): Promise<void> {
  if (busy(context)) {
    await say(context, chatId, "An AGY job is running. Wait for it to finish (or /cancel) before signing out.");
    return;
  }
  const email = await snapshotCurrent(context).catch(() => null);
  const result = await runAgy(context, ["logout"]);
  await say(
    context,
    chatId,
    result.ok
      ? `Signed out${email ? ` (${email} stays saved – restore it with /switchacc)` : ""}. Use /login to sign in again.`
      : `Logout failed: ${result.out}`
  );
}
