import puppeteer from "@cloudflare/puppeteer";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      updateGitHubFile(env).catch((err) => {
        console.error(`Cron Error: ${err.message}`);
      })
    );
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== "/") {
      return new Response("Not found", { status: 404 });
    }

    try {
      const resultMsg = await updateGitHubFile(env);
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

async function fetchDtekAddress(env) {
  if (!env.BROWSER) {
    throw new Error("Missing BROWSER binding in env");
  }

  const city = env.DTEK_CITY;
  const street = env.DTEK_STREET;
  const house = String(env.DTEK_HOUSE || "").trim();

  if (!city || !street || !house) {
    throw new Error("Missing DTEK_CITY, DTEK_STREET or DTEK_HOUSE");
  }

  const browser = await launchBrowserWithRetry(env);
  try {
    const page = await browser.newPage();
    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    );

    // Блокируем тяжёлую статику, чтобы ускорить загрузку и сэкономить браузерное время
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      if (["image", "stylesheet", "font", "media"].includes(req.resourceType())) {
        req.abort();
      } else {
        req.continue();
      }
    });

    await page.goto("https://www.dtek-oem.com.ua/ua/shutdowns", {
      waitUntil: "domcontentloaded",
      timeout: 30000
    });

    // Ждём появления csrf-token в DOM (до 15 секунд)
    await page.waitForSelector('meta[name="csrf-token"]', { timeout: 15000 }).catch(() => {});

    const ajaxPayload = await page.evaluate(
      async ({ cityVal, streetVal, houseVal }) => {
        const bodyText = document.body ? document.body.innerText.trim() : "";
        const csrf = document.querySelector('meta[name="csrf-token"]')?.getAttribute("content") || "";

        if (bodyText.includes("Incapsula incident ID") || bodyText.includes("Request unsuccessful")) {
          return {
            ok: false,
            error: `Blocked by Incapsula. Title: "${document.title}"`
          };
        }

        if (!csrf) {
          return {
            ok: false,
            error: `CSRF token not found. Title: "${document.title}", snippet: ${bodyText.slice(0, 200)}`
          };
        }

        const winFact = window.DisconSchedule?.fact ?? null;
        const winPreset = window.DisconSchedule?.preset ?? null;
        const updateFactVal = winFact?.update || new Date().toLocaleDateString("uk-UA");

        const formData = new URLSearchParams({
          method: "getHomeNum",
          "data[0][name]": "city",
          "data[0][value]": cityVal,
          "data[1][name]": "street",
          "data[1][value]": streetVal,
          "data[2][name]": "house_num",
          "data[2][value]": houseVal,
          "data[3][name]": "updateFact",
          "data[3][value]": updateFactVal
        });

        const res = await fetch("/ua/ajax", {
          method: "POST",
          headers: {
            "Accept": "application/json, text/javascript, */*; q=0.01",
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "X-Requested-With": "XMLHttpRequest",
            "X-CSRF-Token": csrf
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
            ajax: JSON.parse(raw),
            pageFact: winFact,
            pagePreset: winPreset
          };
        } catch {
          return { ok: false, error: `DTEK ajax returned non-JSON: ${raw.slice(0, 200)}` };
        }
      },
      { cityVal: city, streetVal: street, houseVal: house }
    );

    if (!ajaxPayload.ok) {
      throw new Error(ajaxPayload.error);
    }

    return ajaxPayload;
  } finally {
    await browser.close();
  }
}

async function updateGitHubFile(env) {
  // 1. Получаем данные по адресу через Browser Rendering
  const house = String(env.DTEK_HOUSE || "").trim();

  const { ajax, pageFact, pagePreset } = await fetchDtekAddress(env);
  const houseData = ajax?.data?.[house] || null;

  const fact = ajax?.fact || pageFact || null;
  const filteredFactData = {};
  if (fact && fact.data) {
    for (const [key, val] of Object.entries(fact.data)) {
      if (val && val["GPV6.1"]) {
        filteredFactData[key] = { "GPV6.1": val["GPV6.1"] };
      }
    }
  }

  const preset = ajax?.preset || pagePreset || null;
  const presetData = {};
  if (preset && preset.data && preset.data["GPV6.1"]) {
    presetData["GPV6.1"] = preset.data["GPV6.1"];
  }

  // 2. Формируем итоговый JSON
  const result = {
    house: {
      data: houseData,
      update: ajax?.updateTimestamp || null
    }
  };

  const fileContent = JSON.stringify(result);
  const encodedContent = encodeBase64Utf8(fileContent);

  const owner = env.REPO_OWNER;
  const repo = env.REPO_NAME;
  const path = "odesa61h13.json";
  const token = env.GITHUB_TOKEN;

  const headers = {
    "Authorization": `Bearer ${token}`,
    "User-Agent": "Cloudflare-Worker",
    "Accept": "application/vnd.github+json",
    "Content-Type": "application/json"
  };

  // 3. Получаем текущий файл из репозитория и его SHA
  let sha = null;
  let currentContent = null;
  const getRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${path}?ref=main`, { headers });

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
    const logMsg = "No changes detected. Skipping commit.";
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

  const successMsg = `Success: ${path} updated with update time: ${updateTime}`;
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
