import "dotenv/config";
import fs from "fs";
import path from "path";
import axios from "axios";
import { wrapper } from "axios-cookiejar-support";
import { CookieJar } from "tough-cookie";
import * as cheerio from "cheerio";

type AnyObj = Record<string, any>;

type Ticket = {
  numero?: string;
  assunto?: string;
  link?: string;
  artigos: string[];
  informacoes: Record<string, Record<string, string>>;
  descricao?: string;
  quantidade_artigos: number;
};

type OtrsData = {
  timestamp: string;
  titulo_pagina: string;
  tickets: Ticket[];
  total_tickets: number;
};

const env = (k: string, d = "") => (process.env[k] ?? d).trim();

const OTRS_USERNAME = env("OTRS_USERNAME");
const OTRS_PASSWORD = env("OTRS_PASSWORD");
const OTRS_BASE_URL = env("OTRS_BASE_URL", "https://atendimento.sti.ufpb.br/otrs");
const OTRS_QUEUE_ID = env("OTRS_QUEUE_ID", "18");
const OTRS_TIMEOFFSET = env("OTRS_TIMEOFFSET", "-180");
const OTRS_LANG = env("OTRS_LANG", "pt_BR");

const TELEGRAM_TOKEN = env("TELEGRAM_TOKEN");
const TELEGRAM_CHAT_ID = env("TELEGRAM_CHAT_ID");

const INTERVAL_SECONDS = Number(env("INTERVAL_SECONDS", "900"));
const REQUEST_DELAY_SECONDS = Number(env("REQUEST_DELAY_SECONDS", "3"));
const HTTP_TIMEOUT_SECONDS = Number(env("HTTP_TIMEOUT_SECONDS", "20"));

const DATA_DIR = env("DATA_DIR", path.resolve(process.cwd(), "data"));
const CLEANUP_DAYS = Number(env("CLEANUP_DAYS", "7"));

const LOGIN_URL = `${OTRS_BASE_URL}/index.pl`;
const TARGET_URL = `${OTRS_BASE_URL}/index.pl?Action=AgentTicketQueue;QueueID=${encodeURIComponent(OTRS_QUEUE_ID)}`;

const COOKIES_FILE = path.join(DATA_DIR, "otrs_cookies.json");
const OUTPUT_HTML = path.join(DATA_DIR, "otrs_page.html");
const OUTPUT_JSON = path.join(DATA_DIR, "otrs_data.json");
const LOG_FILE = path.join(DATA_DIR, "otrs_log.txt");

function requireEnv() {
  const missing: string[] = [];
  for (const k of ["OTRS_USERNAME", "OTRS_PASSWORD", "TELEGRAM_TOKEN", "TELEGRAM_CHAT_ID"]) {
    if (!env(k)) missing.push(k);
  }
  if (missing.length) throw new Error(`Faltam variáveis: ${missing.join(", ")}`);
}

function nowStr() {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function log(msg: string) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const line = `[${nowStr()}] ${msg}`;
  console.log(line);
  fs.appendFileSync(LOG_FILE, line + "\n", "utf-8");
}

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

function cleanupOldFiles() {
  const cutoff = Date.now() - CLEANUP_DAYS * 24 * 60 * 60 * 1000;
  for (const f of [LOG_FILE, COOKIES_FILE]) {
    try {
      if (fs.existsSync(f)) {
        const st = fs.statSync(f);
        if (st.mtimeMs < cutoff) {
          fs.unlinkSync(f);
          console.log(`🧹 Removido arquivo antigo: ${f}`);
        }
      }
    } catch {}
  }
}

function escapeMarkdownV2(text: string) {
  if (!text) return "";
  const chars = /[_*[\]()~`>#+\-=|{}.!]/g;
  return text.replace(chars, (m) => `\\${m}`);
}

async function tgSendMessageMarkdownV2(text: string) {
  const url = `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`;

  // limite prático (fica abaixo de 4096)
  if (text.length > 3900) text = text.slice(0, 3900) + "\n\n...(mensagem truncada)";

  const payload = {
    chat_id: TELEGRAM_CHAT_ID,
    text,
    parse_mode: "MarkdownV2",
  };

  const resp = await axios.post(url, payload, { timeout: HTTP_TIMEOUT_SECONDS * 1000 });
  if (resp.status !== 200) throw new Error(`Telegram erro HTTP ${resp.status}`);
}

function loadCookieJar(): CookieJar {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(COOKIES_FILE)) return new CookieJar();
  try {
    const raw = fs.readFileSync(COOKIES_FILE, "utf-8");
    const json = JSON.parse(raw);
    const jar = CookieJar.fromJSON(json) as CookieJar;
    log("✓ Cookies carregados.");
    return jar;
  } catch {
    return new CookieJar();
  }
}

function saveCookieJar(jar: CookieJar) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(COOKIES_FILE, JSON.stringify(jar.toJSON()), "utf-8");
  } catch {}
}

function makeClient(jar: CookieJar) {
  const client = wrapper(
    axios.create({
      timeout: HTTP_TIMEOUT_SECONDS * 1000,
      headers: { "User-Agent": "Mozilla/5.0" },
      jar,
      withCredentials: true,
      maxRedirects: 0, // OTRS costuma redirecionar; a gente trata via HTML também
      validateStatus: () => true,
    })
  );
  return client;
}

async function loginNecessary(client: ReturnType<typeof makeClient>) {
  try {
    const r = await client.get(TARGET_URL);
    const html = String(r.data ?? "");
    if (html.includes("Logout") || html.includes("Sair")) return false;
  } catch {}
  return true;
}

async function doLogin(client: ReturnType<typeof makeClient>) {
  log("Efetuando login no OTRS...");
  try {
    const r = await client.get(LOGIN_URL);
    const html = String(r.data ?? "");
    const $ = cheerio.load(html);

    const data: Record<string, string> = {
      Action: "Login",
      RequestedURL: "",
      Lang: OTRS_LANG,
      TimeOffset: OTRS_TIMEOFFSET,
      User: OTRS_USERNAME,
      Password: OTRS_PASSWORD,
    };

    $('input[type="hidden"]').each((_, el) => {
      const name = $(el).attr("name");
      if (!name) return;
      const value = $(el).attr("value") ?? "";
      data[name] = value;
    });

    await sleep(REQUEST_DELAY_SECONDS * 1000);

    // OTRS normalmente aceita form-urlencoded
    const form = new URLSearchParams(data);

    const r2 = await client.post(LOGIN_URL, form.toString(), {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });

    const html2 = String(r2.data ?? "");
    if (html2.includes("Logout") || html2.includes("Sair")) {
      log("✓ Login realizado com sucesso.");
      return true;
    }
    log("✗ Falha no login.");
    return false;
  } catch (e: any) {
    log(`✗ Erro no login: ${String(e?.message || e)}`);
    return false;
  }
}

async function fetchHtml(client: ReturnType<typeof makeClient>) {
  try {
    await sleep(REQUEST_DELAY_SECONDS * 1000);
    const r = await client.get(TARGET_URL);
    if (r.status < 200 || r.status >= 300) throw new Error(`HTTP ${r.status}`);
    const html = String(r.data ?? "");
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(OUTPUT_HTML, html, "utf-8");
    log(`✓ HTML salvo em ${OUTPUT_HTML}`);
    return html;
  } catch (e: any) {
    log(`✗ Erro ao acessar página: ${String(e?.message || e)}`);
    return "";
  }
}

function htmlToJson(html: string): OtrsData {
  const $ = cheerio.load(html);

  const dados: OtrsData = {
    timestamp: new Date().toISOString(),
    titulo_pagina: $("title").text() || "Sem título",
    tickets: [],
    total_tickets: 0,
  };

  const ticketsUl = $("#TicketOverviewLarge");
  if (!ticketsUl.length) {
    dados.total_tickets = 0;
    return dados;
  }

  ticketsUl.find('li.MasterAction').each((_, li) => {
    const ticket: Ticket = {
      artigos: [],
      informacoes: {},
      quantidade_artigos: 0,
    };

    const h2a = $(li).find("h2 a").first();
    if (h2a.length) {
      const href = h2a.attr("href") || "";
      ticket.link = href.startsWith("http") ? href : `https://atendimento.sti.ufpb.br${href}`;

      const texto = h2a.text().trim().replace(/\s+/g, " ");
      if (texto.includes("–")) {
        const [p0, p1] = texto.split("–", 2);
        ticket.numero = p0.replace("Ticket#", "").trim();
        ticket.assunto = (p1 || "").trim();
      } else {
        ticket.assunto = texto;
      }
    }

    // artigos
    const info: Record<string, Record<string, string>> = {};
    let secaoAtual: string | null = null;

    $(li).find('div.Content.ArticleBody').each((__, div) => {
      const texto = $(div).text().trim();
      if (!texto) return;

      ticket.artigos.push(texto);

      const linhas = texto
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

      for (let i = 0; i < linhas.length; i++) {
        const linha = linhas[i];

        if (/^INFORMAÇÕES DO USUÁRIO/i.test(linha)) {
          secaoAtual = "informacoes_usuario";
          info[secaoAtual] = {};
          continue;
        }
        if (/^INFORMAÇÕES DA ABERTURA/i.test(linha)) {
          secaoAtual = "informacoes_abertura";
          info[secaoAtual] = {};
          continue;
        }
        if (/^SOLICITAÇÃO/i.test(linha)) {
          secaoAtual = "solicitacao";
          info[secaoAtual] = {};
          continue;
        }

        const m = linha.match(/^([^:]+):\s*(.*)$/);
        if (m && secaoAtual) {
          const chave = m[1].trim();
          let valor = (m[2] || "").trim();

          if (!valor && i + 1 < linhas.length && !/^[^:]+:\s*/.test(linhas[i + 1])) {
            valor = linhas[i + 1].trim();
            i++;
          }
          info[secaoAtual][chave] = valor;
        }
      }
    });

    ticket.informacoes = info;
    ticket.quantidade_artigos = ticket.artigos.length;

    // descrição
    let descricao = "";
    for (const secao of Object.values(info)) {
      for (const [k, v] of Object.entries(secao)) {
        if (k.toLowerCase().includes("descrição")) {
          descricao = v;
          break;
        }
      }
      if (descricao) break;
    }
    ticket.descricao = descricao;

    dados.tickets.push(ticket);
  });

  dados.total_tickets = dados.tickets.length;
  return dados;
}

function saveJson(dados: OtrsData) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(OUTPUT_JSON, JSON.stringify(dados, null, 2), "utf-8");
  log(`✓ JSON salvo em ${OUTPUT_JSON}`);
}

function detectNewTickets(dadosAtual: OtrsData): Ticket[] {
  let antigos: Ticket[] = [];
  try {
    if (fs.existsSync(OUTPUT_JSON)) {
      const raw = fs.readFileSync(OUTPUT_JSON, "utf-8");
      antigos = (JSON.parse(raw)?.tickets ?? []) as Ticket[];
    }
  } catch {}

  const antigosIds = new Set(antigos.map((t) => t.numero).filter(Boolean) as string[]);
  return dadosAtual.tickets.filter((t) => (t.numero ? !antigosIds.has(t.numero) : true));
}

function formatTelegram(novos: Ticket[]) {
  const partes: string[] = [];
  partes.push("🔔 *Novos chamados detectados no OTRS*");
  partes.push(`_Detectados em ${escapeMarkdownV2(nowStr())}_\n`);

  for (const t of novos) {
    const numero = escapeMarkdownV2(t.numero || "N/D");
    const assunto = escapeMarkdownV2(t.assunto || "Sem assunto");
    const link = escapeMarkdownV2(t.link || "Sem link");

    const info = t.informacoes || {};
    const userInfo = info["informacoes_usuario"] || {};
    const abertura = info["informacoes_abertura"] || {};
    const solicitacao = info["solicitacao"] || {};

    const nome = escapeMarkdownV2(userInfo["Nome"] || "");
    const siape = escapeMarkdownV2(userInfo["Siape"] || "");
    const login = escapeMarkdownV2(userInfo["Login"] || "");
    const unidade = escapeMarkdownV2(userInfo["Unidade"] || "");

    const catalogo = escapeMarkdownV2(abertura["Serviço do Catálogo"] || "");
    const ip = escapeMarkdownV2(abertura["IP"] || "");
    const userAgent = escapeMarkdownV2(abertura["User-Agent"] || "");

    const assuntoSolic = escapeMarkdownV2(solicitacao["Assunto"] || "");
    const emailContato = escapeMarkdownV2(solicitacao["E-mail para contato"] || "");
    const telefone = escapeMarkdownV2(solicitacao["Telefone/Ramal"] || "");
    const local = escapeMarkdownV2(
      solicitacao["Local (sala, setor, auditório, etc.) onde o atendimento deverá ser realizado"] || ""
    );

    const descricao = escapeMarkdownV2(t.descricao || "Sem descrição");

    partes.push(`*Ticket \\#${numero}* — ${assunto}`);
    partes.push(`_Link_: ${link}\n`);

    partes.push("*INFORMAÇÕES DO USUÁRIO*");
    partes.push(`Nome: ${nome}\nSiape: ${siape}\nLogin: ${login}\nUnidade: ${unidade}`);

    partes.push("*INFORMAÇÕES DA ABERTURA*");
    partes.push(`Serviço do Catálogo: ${catalogo}\nIP: ${ip}\nUser\\-Agent: ${userAgent}`);

    partes.push("*SOLICITAÇÃO*");
    partes.push(
      `Assunto: ${assuntoSolic}\nE\\-mail: ${emailContato}\nTelefone/Ramal: ${telefone}\nLocal: ${local}\nDescrição: ${descricao}\n`
    );

    partes.push("─".repeat(30));
  }

  return partes.join("\n");
}

async function mainLoop() {
  requireEnv();
  log("🚀 OTRS Watcher iniciado.");

  while (true) {
    try {
      log("🕓 Iniciando verificação de chamados...");
      cleanupOldFiles();

      const jar = loadCookieJar();
      const client = makeClient(jar);

      if (await loginNecessary(client)) {
        const ok = await doLogin(client);
        if (!ok) {
          saveCookieJar(jar);
          log("✗ Login falhou. Tentará novamente em 15 minutos.");
          await sleep(INTERVAL_SECONDS * 1000);
          continue;
        }
      } else {
        log("✓ Sessão ativa detectada.");
      }

      const html = await fetchHtml(client);
      saveCookieJar(jar);

      if (!html) {
        log("✗ Página vazia ou inacessível. Tentará novamente em 15 minutos.");
        await sleep(INTERVAL_SECONDS * 1000);
        continue;
      }

      const dados = htmlToJson(html);
      const novos = detectNewTickets(dados);

      if (novos.length) {
        log(`🔎 ${novos.length} novo(s) chamado(s) detectado(s). Enviando Telegram...`);
        const msg = formatTelegram(novos);
        await tgSendMessageMarkdownV2(msg);
        log("📨 Mensagem enviada para o Telegram.");
      } else {
        log("Nenhum novo chamado encontrado.");
      }

      saveJson(dados);

      log("✓ Verificação concluída. Aguardando...\n");
      await sleep(INTERVAL_SECONDS * 1000);
    } catch (e: any) {
      log(`✗ Erro inesperado: ${String(e?.message || e)}`);
      await sleep(INTERVAL_SECONDS * 1000);
    }
  }
}

mainLoop().catch((e) => {
  console.error(e);
  process.exit(1);
});
