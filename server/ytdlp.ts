import fs from "fs";
import path from "path";
import { execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

/**
 * Downloads a video from a link (YouTube, Instagram, TikTok and the other sites yt-dlp supports)
 * and reads its public data (title, caption, numbers, top comments) from the .info.json.
 *
 * Cookies: YouTube now asks for a "PO Token" on most downloads, except for YouTube Premium accounts,
 * and Instagram needs a logged-in session. Both are solved with a Netscape cookies.txt:
 *   - YTDLP_COOKIES: path of a cookies.txt mounted in the container (e.g. /app/data/cookies.txt), or
 *   - the "cookies" text sent with the request (used only for that request and then deleted).
 */

export interface LinkDownload {
  videoPath: string;
  info: any;
  name: string;      // <perfil>_<id>, safe for folders
  legenda: string;   // title + description / caption
  comentarios: string;
  leiaMe: string;
}

export function isAllowedUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const host = u.hostname.toLowerCase();
    // only public sites: no localhost, internal names or bare IPs
    if (host === "localhost" || !host.includes(".") || /^[\d.]+$/.test(host) || host.includes(":")) return false;
    return true;
  } catch {
    return false;
  }
}

function safe(s: string) {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[-_.]+/, "").slice(0, 120);
}

/** @handle of the author: YouTube gives "@handle" in uploader_id; Instagram gives a number there and the username in channel */
function handleOf(info: any): string {
  const id = String(info.uploader_id || "");
  const h = id && !/^\d+$/.test(id) ? id : (info.channel || info.uploader || id || "video");
  return String(h).replace(/^@/, "");
}

const n = (v: any) => (typeof v === "number" ? v.toLocaleString("pt-BR") : "n/d");

function formatComments(info: any): string {
  const list: any[] = Array.isArray(info.comments) ? info.comments : [];
  return list
    .filter((c) => !c.parent || c.parent === "root")
    .sort((a, b) => (b.like_count || 0) - (a.like_count || 0))
    .slice(0, 50)
    .map((c) => `[${c.like_count || 0} curtidas] @${String(c.author || "?").replace(/^@/, "")}: ${String(c.text || "").replace(/\s+/g, " ").trim()}`)
    .join("\n");
}

function buildLeiaMe(url: string, info: any): string {
  const perfil = handleOf(info);
  const date = info.upload_date ? `${info.upload_date.slice(0, 4)}-${info.upload_date.slice(4, 6)}-${info.upload_date.slice(6, 8)}` : "n/d";
  const followers = info.channel_follower_count;
  const views = info.view_count;
  const ratio = typeof followers === "number" && followers > 0 && typeof views === "number"
    ? ` | razão views÷seguidores ${(views / followers).toFixed(2)}` : "";
  return [
    `${info.extractor_key || "Link"} ${info.webpage_url || url}`,
    `@${perfil}${info.channel && info.channel !== perfil ? ` (${info.channel})` : ""}`,
    `${n(followers)} seguidores`,
    `${n(views)} views`,
    `${n(info.like_count)} curtidas`,
    `${n(info.comment_count)} comentários`,
    `publicado ${date}`,
    `${info.duration ? Math.round(info.duration) : "?"} s`,
  ].join(" | ") + ratio + (info.title ? `\nTítulo: ${info.title}` : "");
}

/**
 * Runs yt-dlp into workDir/download. maxHeight keeps long videos small (480 by default).
 * Throws with a readable message when the site refuses (login, PO Token, private post...).
 */
export async function downloadFromLink(
  url: string, workDir: string, opts: { maxHeight?: number; cookiesText?: string; comments?: boolean } = {},
): Promise<LinkDownload> {
  const dir = path.join(workDir, "download");
  fs.mkdirSync(dir, { recursive: true });
  const h = Math.min(1080, Math.max(240, opts.maxHeight || 480));

  const args = [
    "--no-playlist", "--no-progress", "--no-warnings",
    "--js-runtimes", "node",
    "-f", `bv*[height<=${h}][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=${h}]+ba/b[height<=${h}]/b`,
    "--merge-output-format", "mp4",
    "--write-info-json",
    "-o", path.join(dir, "video.%(ext)s"),
    "--socket-timeout", "30",
    "--retries", "3",
  ];
  if (opts.comments !== false) {
    args.push("--write-comments", "--extractor-args", "youtube:max_comments=80,all,0,0;comment_sort=top");
  }

  // Cookies: a copy, because yt-dlp rewrites the file it reads
  let cookiesPath: string | undefined;
  if (opts.cookiesText && opts.cookiesText.trim()) {
    cookiesPath = path.join(workDir, "cookies.txt");
    fs.writeFileSync(cookiesPath, opts.cookiesText.trim() + "\n", { mode: 0o600 });
  } else if (process.env.YTDLP_COOKIES && fs.existsSync(process.env.YTDLP_COOKIES)) {
    cookiesPath = path.join(workDir, "cookies.txt");
    fs.copyFileSync(process.env.YTDLP_COOKIES, cookiesPath);
  }
  if (cookiesPath) args.push("--cookies", cookiesPath);
  args.push("--", url);

  try {
    await execFileAsync(process.env.YTDLP_BIN || "yt-dlp", args, {
      cwd: dir, timeout: 20 * 60 * 1000, maxBuffer: 20 * 1024 * 1024,
    });
  } catch (e: any) {
    const stderr = String(e?.stderr || e?.message || e);
    const line = stderr.split("\n").filter((l) => /ERROR/.test(l)).pop() || stderr.split("\n").filter(Boolean).pop() || "";
    let hint = "";
    if (/Sign in to confirm|not a bot|login required|requires authentication|rate-limit reached|use --cookies/i.test(stderr)) {
      hint = " O site pediu login: configure YTDLP_COOKIES com o cookies.txt de uma conta logada.";
    } else if (/HTTP Error 403|PO Token|po_token/i.test(stderr)) {
      hint = " O YouTube recusou o download (PO Token): use cookies de uma conta YouTube Premium em YTDLP_COOKIES e reconstrua o app para atualizar o yt-dlp.";
    }
    throw new Error(`Não consegui baixar o link. ${line.replace(/^.*ERROR:\s*/, "").slice(0, 300)}${hint}`);
  } finally {
    if (cookiesPath && fs.existsSync(cookiesPath)) fs.unlinkSync(cookiesPath);
  }

  const files = fs.readdirSync(dir);
  const video = files.find((f) => /^video\.(mp4|mkv|webm|mov)$/i.test(f));
  if (!video) throw new Error("O download terminou sem arquivo de vídeo (o post pode ser só imagem).");
  const infoFile = files.find((f) => f.endsWith(".info.json"));
  const info = infoFile ? JSON.parse(fs.readFileSync(path.join(dir, infoFile), "utf8")) : {};

  const perfil = safe(handleOf(info));
  const name = [perfil, safe(String(info.id || ""))].filter(Boolean).join("_") || "video";
  const legenda = [info.title, info.description].filter((t: any) => t && String(t).trim()).join("\n\n");

  return {
    videoPath: path.join(dir, video),
    info,
    name,
    legenda,
    comentarios: formatComments(info),
    leiaMe: buildLeiaMe(url, info),
  };
}
