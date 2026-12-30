import puppeteer from "@cloudflare/puppeteer";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const DTEK_URL = "https://www.dtek-oem.com.ua/ua/shutdowns";
const AJAX_URL = "https://www.dtek-oem.com.ua/ua/ajax";
const CACHE_KEY = "dtek_session_v1";
const CACHE_TTL_SEC = 3600; // 60 минут
const FALLBACK_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export default {
  async scheduled(event, env, ctx) {
    // Открывать браузер разрешено ТОЛЬКО по 30-минутному расписанию
    const isBrowserCron = event.cron === "*/30 * * * *";

    ctx.waitUntil(
      updateGitHubFile(env, {
        forceBrowser: isBrowserCron,
        allowBrowser: isBrowserCron
      }).catch((err) => {
        console.error(`Cron Error (${event.cron}): ${err.message}`);
      })
    );
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== "/") {
      return new Response("Not found", { status: 404 });
    }

    const forceBrowser = url.searchParams.get("refresh") === "1";

    try {
      const resultMsg = await updateGitHubFile(env, {
        forceBrowser,
        allowBrowser: forceBrowser
      });
      return new Response(resultMsg, {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8" }
      });
    } catch (err) {
      console.error(`Fetch Error: ${err.message}`);
      return new Response(`Error: ${err.message}`, {
        status: 500,
        headers: { "Content-Type": "text/plain; charset=utf-8" }
      });
    }
  }
};

async function launchBrowserWithRetry(env, maxAttempts = 2, retryDelayMs = 22000) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await puppeteer.launch(env.BROWSER);
    } catch (err) {
      const msg = String(err?.message || err);
      const isRateLimit = msg.includes("429") || msg.toLowerCase().includes("rate limit");
      if (isRateLimit && attempt < maxAttempts) {
        console.warn(`Browser launch 429 on attempt ${attempt}, retrying in ${retryDelayMs}ms...`);
        await sleep(retryDelayMs);
        continue;
      }
      throw err;
    }
  }
}

async function getSessionViaBrowser(env, city, street, house) {
  if (!env.BROWSER) {
    throw new Error("Missing BROWSER binding in env");
  }

  const browser = await launchBrowserWithRetry(env);
  try {
    const page = await browser.newPage();
    const browserUa = await browser.userAgent().catch(() => "");
    const userAgent = browserUa || FALLBACK_USER_AGENT;
    await page.setUserAgent(userAgent);

    // На время диагностики не блокируем стили и скрипты, чтобы Incapsula могла доотработать
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      if (["image", "font", "media"].includes(req.resourceType())) {
        req.abort().catch(() => {});
      } else {
        req.continue().catch(() => {});
      }
    });

    const response = await page.goto(DTEK_URL, {
      waitUntil: "networkidle2",
      timeout: 30000
    });
    const navStatus = response ? response.status() : null;

    // Даём JS-челленджу время на перезагрузку и появление csrf-token
    await page.waitForSelector('meta[name="csrf-token"]', { timeout: 15000 }).catch(() => {});

    const pageInfo = await page.evaluate(() => {
      const bodyText = document.body ? document.body.innerText.trim() : "";
      const csrf = document.querySelector('meta[name="csrf-token"]')?.getAttribute("content") || "";
      const outerHtml = document.documentElement ? document.documentElement.outerHTML : "";
      const htmlLen = outerHtml.length;
      const htmlSnippet = outerHtml.slice(0, 400).replace(/\s+/g, " ");
      const winFact = window.DisconSchedule?.fact ?? null;
      const winPreset = window.DisconSchedule?.preset ?? null;
      return {
        url: location.href,
        bodyText,
        csrf,
        htmlLen,
        htmlSnippet,
        winFact,
        winPreset,
        title: document.title
      };
    });

    console.log(
      `Browser diag: status=${navStatus} url=${pageInfo.url} title=${JSON.stringify(pageInfo.title)} htmlLen=${pageInfo.htmlLen} hasCsrf=${Boolean(pageInfo.csrf)} fact=${pageInfo.winFact?.update ?? null}`
    );

    if (
      pageInfo.bodyText.includes("Incapsula incident ID") ||
      pageInfo.bodyText.includes("Request unsuccessful") ||
      pageInfo.htmlSnippet.includes("_Incapsula_Resource")
    ) {
      throw new Error(
        `Blocked by Incapsula. URL: ${pageInfo.url}, Title: "${pageInfo.title}", htmlLen=${pageInfo.htmlLen}, html=${pageInfo.htmlSnippet}`
      );
    }

    if (!pageInfo.csrf) {
      throw new Error(
        `CSRF token not found. URL: ${pageInfo.url}, Title: "${pageInfo.title}", htmlLen=${pageInfo.htmlLen}, html=${pageInfo.htmlSnippet}`
      );
    }

    // Собираем куки домена ДТЭК (включая HttpOnly от Incapsula)
    const cookies = await page.cookies();
    const cookieHeader = cookies
      .filter((c) => !c.domain || c.domain.includes("dtek-oem.com.ua"))
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");

    const ajaxPayload = await page.evaluate(
      async ({ cityVal, streetVal, houseVal, csrfToken, updateFactDefault }) => {
        const formData = new URLSearchParams({
          method: "getHomeNum",
          "data[0][name]": "city",
          "data[0][value]": cityVal,
          "data[1][name]": "street",
          "data[1][value]": streetVal,
          "data[2][name]": "house_num",
          "data[2][value]": houseVal,
          "data[3][name]": "updateFact",
          "data[3][value]": updateFactDefault
        });

        const res = await fetch("/ua/ajax", {
          method: "POST",
          headers: {
            "Accept": "application/json, text/javascript, */*; q=0.01",
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "X-Requested-With": "XMLHttpRequest",
            "X-CSRF-Token": csrfToken
          },
          body: formData.toString()
        });

        const raw = await res.text();
        if (!res.ok) {
          return { ok: false, error: `DTEK ajax HTTP ${res.status}: ${raw.slice(0, 200)}` };
        }

        try {
          return {
            ok: true,
            ajax: JSON.parse(raw)
          };
        } catch {
          return { ok: false, error: `DTEK ajax returned non-JSON: ${raw.slice(0, 200)}` };
        }
      },
      {
        cityVal: city,
        streetVal: street,
        houseVal: house,
        csrfToken: pageInfo.csrf,
        updateFactDefault: pageInfo.winFact?.update || new Date().toLocaleDateString("uk-UA")
      }
    );

    if (!ajaxPayload.ok) {
      throw new Error(ajaxPayload.error);
    }

    // Сохраняем токен и куки в KV на 60 минут для промежуточных быстрых опросов
    if (env.DTEK_CACHE) {
      const session = {
        csrf: pageInfo.csrf,
        cookie: cookieHeader,
        userAgent,
        updateFact: pageInfo.winFact?.update || ajaxPayload.ajax?.updateTimestamp || null,
        savedAt: Date.now()
      };
      await env.DTEK_CACHE.put(CACHE_KEY, JSON.stringify(session), {
        expirationTtl: CACHE_TTL_SEC
      });
    }

    return {
      ajax: ajaxPayload.ajax,
      pageFact: pageInfo.winFact,
      pagePreset: pageInfo.winPreset,
      fromBrowser: true
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

async function queryAjaxDirect(session, city, street, house) {
  const updateFactVal = session.updateFact || new Date().toLocaleDateString("uk-UA");
  const ageMin = session.savedAt ? ((Date.now() - session.savedAt) / 60000).toFixed(1) : "n/a";

  const formData = new URLSearchParams({
    method: "getHomeNum",
    "data[0][name]": "city",
    "data[0][value]": city,
    "data[1][name]": "street",
    "data[1][value]": street,
    "data[2][name]": "house_num",
    "data[2][value]": house,
    "data[3][name]": "updateFact",
    "data[3][value]": updateFactVal
  });

  const res = await fetch(AJAX_URL, {
    method: "POST",
    headers: {
      "Accept": "application/json, text/javascript, */*; q=0.01",
      "Accept-Language": "uk-UA,uk;q=0.9,en-US;q=0.8,en;q=0.7",
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "X-Requested-With": "XMLHttpRequest",
      "X-CSRF-Token": session.csrf,
      "Cookie": session.cookie,
      "Referer": DTEK_URL,
      "Origin": "https://www.dtek-oem.com.ua",
      "User-Agent": session.userAgent || FALLBACK_USER_AGENT
    },
    body: formData.toString()
  });

  const raw = await res.text();
  if (!res.ok) {
    const ct = res.headers.get("content-type") || "";
    throw new Error(
      `Direct ajax HTTP ${res.status} (ageMin=${ageMin}, ct=${ct}): ${raw.slice(0, 120)}`
    );
  }

  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`Direct ajax returned non-JSON (ageMin=${ageMin}): ${raw.slice(0, 120)}`);
  }
}

async function fetchDtekAddress(env, { forceBrowser = false, allowBrowser = true } = {}) {
  const city = env.DTEK_CITY;
  const street = env.DTEK_STREET;
  const house = String(env.DTEK_HOUSE || "").trim();

  if (!city || !street || !house) {
    throw new Error("Missing DTEK_CITY, DTEK_STREET or DTEK_HOUSE");
  }

  // Пытаемся сделать лёгкий прямой AJAX-запрос по сохранённым кукам из KV
  if (!forceBrowser && env.DTEK_CACHE) {
    const cachedRaw = await env.DTEK_CACHE.get(CACHE_KEY);
    if (cachedRaw) {
      try {
        const session = JSON.parse(cachedRaw);
        if (session?.csrf && session?.cookie) {
          const ajax = await queryAjaxDirect(session, city, street, house);
          return { ajax, pageFact: null, pagePreset: null, fromBrowser: false };
        }
      } catch (err) {
        if (!allowBrowser) {
          return { skipped: true, reason: `Direct AJAX failed (${err.message}); browser disabled for this run` };
        }
        console.warn(`Direct AJAX failed (${err.message}), falling back to browser...`);
      }
    }
  }

  if (!allowBrowser) {
    return { skipped: true, reason: "No valid KV session; browser disabled for this run" };
  }

  return getSessionViaBrowser(env, city, street, house);
}

async function updateGitHubFile(env, { forceBrowser = false, allowBrowser = true } = {}) {
  const owner = env.REPO_OWNER;
  const repo = env.REPO_NAME;
  const path = "odesa61h13.json";
  const token = env.GITHUB_TOKEN;

  if (!owner || !repo || !token) {
    throw new Error("Missing REPO_OWNER, REPO_NAME or GITHUB_TOKEN");
  }

  // 1. Получаем данные по адресу (из кэша KV или через Browser Rendering)
  const house = String(env.DTEK_HOUSE || "").trim();

  const dtekRes = await fetchDtekAddress(env, { forceBrowser, allowBrowser });
  if (dtekRes.skipped) {
    if (!dtekRes.reason.includes("Direct ajax HTTP 403")) {
      console.warn(`Skipped: ${dtekRes.reason}`);
    }
    return `Skipped: ${dtekRes.reason}`;
  }

  const { ajax, fromBrowser } = dtekRes;
  const houseData = ajax?.data?.[house] || null;

  // 2. Формируем итоговый JSON
  const result = {
    house: {
      data: houseData,
      update: ajax?.updateTimestamp || null
    }
  };

  const fileContent = JSON.stringify(result);
  const encodedContent = encodeBase64Utf8(fileContent);

  const headers = {
    "Authorization": `Bearer ${token}`,
    "User-Agent": "Cloudflare-Worker",
    "Accept": "application/vnd.github+json",
    "Content-Type": "application/json"
  };

  // 3. Получаем текущий файл из репозитория и его SHA
  let sha = null;
  let currentContent = null;
  const getRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${path}?ref=main`, {
    headers
  });

  if (getRes.ok) {
    const fileData = await getRes.json();
    sha = fileData.sha;
    if (fileData.content) {
      currentContent = decodeBase64Utf8(fileData.content.replace(/\n/g, ""));
    }
  } else if (getRes.status !== 404) {
    const errText = await getRes.text();
    throw new Error(`GitHub GET error (${getRes.status}): ${errText}`);
  }

  // Если данные не изменились — выходим без отправки коммита
  if (currentContent === fileContent) {
    const logMsg = `No changes detected (${fromBrowser ? "browser" : "direct-ajax"}). Skipping commit.`;
    console.log(logMsg);
    return logMsg;
  }

  // 4. Формируем сообщение коммита с датой из house.update
  const updateRaw = result.house?.update || "unknown";
  const updateTime = updateRaw.trim().replace(/^(\d{1,2}:\d{2})\s+(\d{2}\.\d{2}\.\d{4})$/, "$2 $1");
  const commitMessage = `update house (${updateTime})`;

  const body = {
    message: commitMessage,
    content: encodedContent,
    branch: "main"
  };
  if (sha) body.sha = sha;

  const putRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${path}`, {
    method: "PUT",
    headers,
    body: JSON.stringify(body)
  });

  if (!putRes.ok) {
    const errText = await putRes.text();
    throw new Error(`GitHub API error (${putRes.status}): ${errText}`);
  }

  const successMsg = `Success (${fromBrowser ? "browser" : "direct-ajax"}): ${path} updated with update time: ${updateTime}`;
  console.log(successMsg);
  return successMsg;
}

function encodeBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function decodeBase64Utf8(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}
