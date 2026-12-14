import puppeteer from "@cloudflare/puppeteer";

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      updateGitHubFile(env).catch(err => {
        console.error(`Cron Error: ${err.message}`);
      })
    );
  },

  async fetch(request, env, ctx) {
    // Ручной запуск через браузер
    try {
      const resultMsg = await updateGitHubFile(env);
      return new Response(resultMsg, { status: 200 });
    } catch (err) {
      console.error(`Fetch Error: ${err.message}`);
      return new Response(`Error: ${err.message}`, { status: 500 });
    }
  }
};

async function fetchDtekAddress(env) {
  if (!env.BROWSER) {
    throw new Error("Missing BROWSER binding in env");
  }

  const city = env.DTEK_CITY || "м. Одеса";
  const street = env.DTEK_STREET;
  const house = String(env.DTEK_HOUSE || "").trim();

  if (!street || !house) {
    throw new Error("Missing DTEK_STREET or DTEK_HOUSE");
  }

  const browser = await puppeteer.launch(env.BROWSER);
  try {
    const page = await browser.newPage();
    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    );

    await page.goto("https://www.dtek-oem.com.ua/ua/shutdowns", {
      waitUntil: "domcontentloaded",
      timeout: 30000
    });

    await new Promise(resolve => setTimeout(resolve, 2500));

    const ajaxPayload = await page.evaluate(
      async ({ cityVal, streetVal, houseVal }) => {
        const html = document.documentElement ? document.documentElement.outerHTML : "";
        const bodyText = document.body ? document.body.innerText : "";

        if (html.includes("_Incapsula_Resource") || bodyText.includes("Incapsula incident ID")) {
          return {
            ok: false,
            error: `Blocked by Incapsula even in Browser Rendering. Title: "${document.title}"`
          };
        }

        const csrf = document.querySelector('meta[name="csrf-token"]')?.getAttribute("content") || "";
        if (!csrf) {
          return {
            ok: false,
            error: `CSRF token not found (title: "${document.title}")`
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
  const city = env.DTEK_CITY || "м. Одеса";
  const street = env.DTEK_STREET;
  const house = String(env.DTEK_HOUSE || "").trim();

  const { ajax, pageFact, pagePreset } = await fetchDtekAddress(env);
  const houseData = ajax?.data?.[house] ?? ajax;

  // 2. Формируем итоговый JSON
  const result = {
    city,
    street,
    house,
    data: houseData,
    fact: ajax?.fact || pageFact || null,
    preset: ajax?.preset || pagePreset || null
  };

  const fileContent = JSON.stringify(result);
  const encodedContent = btoa(unescape(encodeURIComponent(fileContent)));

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
    try {
      currentContent = decodeURIComponent(escape(atob(fileData.content.replace(/\n/g, ""))));
    } catch (e) {
      currentContent = atob(fileData.content.replace(/\n/g, ""));
    }
  }

  // Если данные не изменились — выходим без отправки коммита
  if (currentContent === fileContent) {
    const logMsg = "No changes detected. Skipping commit.";
    console.log(logMsg);
    return logMsg;
  }

  // 4. Формируем сообщение коммита с датой из fact.update
  const updateTime = result.fact?.update || "unknown";
  const commitMessage = `update 6.1 (${updateTime})`;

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
