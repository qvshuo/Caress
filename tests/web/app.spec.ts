import { test, expect } from "@playwright/test";
const settings = {
  batch_limit: 5000,
  configured: true,
  emby: { url: "http://emby:8096", has_api_key: true, library_ids: ["lib"] },
  translation: {
    endpoint: "https://translator/v1",
    model: "",
    has_api_key: false,
  },
  routes: {
    censored: ["javdb", "javbus"],
    uncensored: ["javdb"],
    fc2: ["fc2"],
    unknown: ["javdb"],
  },
};
const work = {
  id: "1",
  code: "ABC-123",
  title: "Emby 当前标题",
  original_title: "原始标题",
  plot: "Emby 当前简介",
  status: "success",
  people: [],
  media: [{ path: "/strm/ABC-123.strm", filename: "ABC-123.strm" }],
  studios: [],
  genres: [],
  tags: [],
  backdrops: [],
  poster: null,
  emby_url: "/web/index.html#!/item?id=1",
};
test.beforeEach(async ({ page }) => {
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const data =
      path === "/api/settings"
        ? settings
        : path === "/api/settings/libraries"
          ? [{ id: "lib", name: "电影" }]
          : path === "/api/batch"
            ? null
            : path === "/api/works/1"
              ? work
              : path === "/api/works"
                ? { items: [work], total: 1 }
                : {};
    await route.fulfill({ json: data });
  });
});
test("only works and settings; live detail is read-only", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("navigation")).toContainText("作品");
  await expect(page.getByRole("navigation").getByRole("link")).toHaveCount(2);
  await page.getByRole("row", { name: "查看 ABC-123" }).click();
  await expect(
    page.getByRole("heading", { name: "Emby 当前标题" }),
  ).toBeVisible();
  await expect(page.getByText("Emby 当前简介")).toBeVisible();
  await expect(page.getByRole("textbox")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "裁剪封面" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Emby 中打开" })).toHaveAttribute(
    "href",
    /emby:8096/,
  );
});
test("offline errors do not show stale library data", async ({ page }) => {
  await page.route("**/api/works?**", (route) =>
    route.fulfill({ status: 502, json: { detail: "无法连接 Emby" } }),
  );
  await page.goto("/");
  await expect(page.getByRole("alert")).toContainText("无法连接 Emby");
  await expect(page.getByText("Emby 当前标题")).toHaveCount(0);
});

test("unconfigured library shows only the setup prompt", async ({ page }) => {
  let workRequests = 0;
  await page.route("**/api/settings", (route) =>
    route.fulfill({ json: { ...settings, configured: false } }),
  );
  await page.route("**/api/works?**", (route) => {
    workRequests++;
    return route.fulfill({ status: 400, json: { detail: "请先配置 Emby 地址和 API Key" } });
  });
  await page.goto("/");
  await page.getByRole("navigation").getByRole("link", { name: "作品" }).click();
  await expect(page.getByText("请先连接 Emby 并选择媒体库")).toBeVisible();
  await expect(page.getByText("请先配置 Emby 地址和 API Key")).toHaveCount(0);
  await expect(page.getByText("未找到匹配作品")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "刷新作品列表" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "开始处理" })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "处理方式" })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "筛选版本" })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "筛选状态" })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "搜索番号或标题" })).toHaveCount(0);
  await expect(page.getByRole("table")).toHaveCount(0);
  expect(workRequests).toBe(0);
});

test("library clears stale works when configuration changes and reloads after setup", async ({ page }) => {
  let configured = true;
  let workRequests = 0;
  await page.route("**/api/settings", (route) => {
    if (route.request().method() === "PUT") configured = !configured;
    return route.fulfill({ json: { ...settings, configured } });
  });
  await page.route("**/api/works?**", (route) => {
    workRequests++;
    return route.fulfill({ json: { items: [work], total: 1, order: [] } });
  });
  await page.goto("/");
  await expect(page.getByRole("row", { name: "查看 ABC-123" })).toBeVisible();
  await page.getByRole("navigation").getByRole("link", { name: "设置" }).click();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("已保存")).toBeVisible();
  await page.getByRole("navigation").getByRole("link", { name: "作品" }).click();
  await expect(page.getByText("请先连接 Emby 并选择媒体库")).toBeVisible();
  await expect(page.getByText("Emby 当前标题")).toHaveCount(0);
  const before = workRequests;
  await page.getByRole("navigation").getByRole("link", { name: "设置" }).click();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("已保存")).toBeVisible();
  await page.getByRole("navigation").getByRole("link", { name: "作品" }).click();
  await expect(page.getByRole("row", { name: "查看 ABC-123" })).toBeVisible();
  expect(workRequests).toBeGreaterThan(before);
});
test("settings use comma-separated routes without operational knobs", async ({
  page,
}) => {
  let saved: Record<string, unknown> | undefined;
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() === "PUT") {
      saved = route.request().postDataJSON();
      await route.fulfill({ json: saved });
    } else await route.fulfill({ json: settings });
  });
  await page.goto("/#settings");
  await expect(page.getByLabel("API Key", { exact: true }).first()).toHaveValue("");
  const order = await page.locator("legend").allTextContents();
  expect(order.slice(0, 3)).toEqual(["Emby", "翻译", "来源优先级"]);
  await expect(page.getByText("JavDB Cookie")).toHaveCount(0);
  await page.getByLabel("有码", { exact: true }).fill("javbus, javdb");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect.poll(() => saved).toBeDefined();
  expect((saved!.routes as Record<string, string[]>).censored).toEqual([
    "javbus",
    "javdb",
  ]);
  await expect(page.getByRole("status")).toContainText("已保存");
});

test("connect validates unsaved input and reveals libraries in one action", async ({
  page,
}) => {
  let input: unknown;
  await page.route("**/api/settings/libraries", (route) => {
    input = route.request().postDataJSON();
    return route.fulfill({ json: [{ id: "lib", name: "电影" }] });
  });
  await page.goto("/#settings");
  await page.getByLabel("服务器地址").fill("http://new:8096");
  await page.getByRole("button", { name: "连接", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "电影" })).toBeVisible();
  expect((input as typeof settings).emby.url).toBe("http://new:8096");
  await expect(page.getByRole("status")).toHaveCount(0);
});

test("changing Emby input invalidates a pending connection response", async ({
  page,
}) => {
  let release!: () => void;
  const previous = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/settings/libraries", async (route) => {
    const input = route.request().postDataJSON() as typeof settings;
    if (input.emby.url === "http://emby:8096") await previous;
    await route
      .fulfill({
        json: [
          {
            id: input.emby.url,
            name: input.emby.url === "http://emby:8096" ? "旧库" : "新库",
          },
        ],
      })
      .catch(() => {});
  });
  await page.goto("/#settings");
  await page.getByLabel("服务器地址").fill("http://new:8096");
  await page.getByRole("button", { name: "连接", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "新库" })).toBeVisible();
  release();
  await expect(page.getByRole("checkbox", { name: "旧库" })).toHaveCount(0);
});

test("page controls support direct jumps and preserve position after detail", async ({
  page,
}) => {
  const requests: URL[] = [];
  await page.route("**/api/works?**", (route) => {
    const url = new URL(route.request().url());
    requests.push(url);
    const number = Math.floor(Number(url.searchParams.get("offset")) / 100) + 1;
    return route.fulfill({
      json: {
        total: 250,
        items: [{ ...work, id: String(number), title: `第 ${number} 页` }],
      },
    });
  });
  await page.route("**/api/works/3", (route) =>
    route.fulfill({ json: { ...work, id: "3" } }),
  );
  await page.goto("/");
  await expect(page.getByRole("table")).toBeVisible();
  await page.getByRole("combobox", { name: "页码", exact: true }).click();
  await page.getByRole("option", { name: "3 / 3", exact: true }).click();
  await expect(
    page.getByRole("cell", { name: "第 3 页", exact: true }),
  ).toBeVisible();
  expect(requests.at(-1)!.searchParams.get("offset")).toBe("200");
  await page.getByRole("row", { name: "查看 ABC-123" }).click();
  await page.getByRole("link", { name: "返回", exact: true }).click();
  await expect(
    page.getByRole("combobox", { name: "页码", exact: true }),
  ).toContainText("3 / 3");
  await page.getByRole("combobox", { name: "每页条数" }).click();
  await page.getByRole("option", { name: "每页 1000 条", exact: true }).click();
  await expect
    .poll(() => requests.at(-1)!.searchParams.get("limit"))
    .toBe("1000");
});

test("crop drags at 2:3 and saves Primary without starting a scrape", async ({
  page,
}) => {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="90"><rect width="120" height="90" fill="#37647e"/></svg>';
  const preview = "data:image/svg+xml," + encodeURIComponent(svg);
  let previews = 0,
    applied: number[] | undefined,
    batches = 0,
    sourceReads = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/batch"
    )
      batches++;
  });
  await page.route("**/api/works/1/crop/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path.endsWith("/source")) {
      sourceReads++;
    }
    if (path.endsWith("/image")) {
      await route.fulfill({ contentType: "image/svg+xml", body: svg });
      return;
    }
    const input = route.request().postDataJSON() as { box?: number[] } | null;
    if (path.endsWith("/apply")) {
      applied = input?.box;
      await route.fulfill({ json: { success: true } });
      return;
    }
    if (path.endsWith("/preview")) previews++;
    await route.fulfill({
      json: {
        token: "session",
        box: input?.box || [20, 0, 60, 90],
        width: 120,
        height: 90,
        preview,
      },
    });
  });
  await page.goto("/#library/work/1");
  await page.getByRole("button", { name: "裁剪封面", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("img", { name: "裁剪原图" })).toBeVisible();
  await dialog.getByRole("button", { name: "重置选框" }).click();
  await expect.poll(() => previews).toBe(1);
  const selection = dialog.locator(".ReactCrop__crop-selection");
  const bounds = await selection.boundingBox();
  if (!bounds) throw new Error("Crop selection missing");
  await page.mouse.move(
    bounds.x + bounds.width / 2,
    bounds.y + bounds.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    bounds.x + bounds.width / 2 + 10,
    bounds.y + bounds.height / 2,
    { steps: 5 },
  );
  await page.mouse.up();
  await expect.poll(() => previews).toBeGreaterThan(1);
  expect(sourceReads).toBe(1);
  await page.setViewportSize({ width: 568, height: 320 });
  await expect.poll(async () => (await dialog.locator('[data-slot="crop-stage"]').boundingBox())?.height).toBeGreaterThanOrEqual(112);
  const landscapeDialog = (await dialog.boundingBox())!;
  const landscapeSave = (await dialog.getByRole("button", { name: "保存", exact: true }).boundingBox())!;
  expect(landscapeSave.y + landscapeSave.height).toBeLessThanOrEqual(landscapeDialog.y + landscapeDialog.height);
  await dialog.getByText("精确调整", { exact: true }).click();
  const afterDrag = previews;
  await dialog.getByRole("button", { name: "向右移动" }).click();
  await expect.poll(() => previews).toBeGreaterThan(afterDrag);
  await dialog.getByText("精确调整", { exact: true }).click();
  await page.setViewportSize({ width: 375, height: 812 });
  const frame = await dialog.boundingBox();
  expect(frame!.x + frame!.width).toBeLessThanOrEqual(375);
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(applied).toBeDefined();
  expect(applied![2] * 3).toBe(applied![3] * 2);
  expect(batches).toBe(0);
});

test("crop save remains successful when the subsequent detail refresh fails", async ({ page }) => {
  let saved = false;
  await page.route("**/api/works/1", (route) =>
    saved
      ? route.fulfill({ status: 502, json: { detail: "详情查询失败" } })
      : route.fulfill({ json: work }),
  );
  await page.route("**/api/works/1/crop/**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/source")) {
      expect(url.searchParams.has("source")).toBe(false);
      return route.fulfill({ json: { token: "session", box: [0, 0, 60, 90], width: 120, height: 90, preview: "" } });
    }
    if (url.pathname.endsWith("/image"))
      return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="90"/>' });
    if (url.pathname.endsWith("/apply")) {
      saved = true;
      return route.fulfill({ json: { success: true } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto("/#library/work/1");
  await page.getByRole("combobox", { name: "数据来源" }).click();
  await page.getByRole("option", { name: "JavDB", exact: true }).click();
  await page.getByRole("button", { name: "裁剪封面" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("img", { name: "裁剪原图" })).toBeVisible();
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("alert")).toContainText("详情查询失败");
  await expect(page.getByRole("button", { name: "重新加载" })).toBeVisible();
});

test("processed work status is shared by list, filter and detail", async ({ page }) => {
  let selected = "";
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/works") selected = url.searchParams.get("status") || "";
  });
  await page.goto("/");
  await expect(page.getByRole("row", { name: "查看 ABC-123" }).locator("[data-slot=badge]")).toHaveText("已处理");
  await page.getByRole("combobox", { name: "筛选状态" }).click();
  await expect(page.getByRole("option", { name: "处理中" })).toHaveCount(0);
  await page.getByRole("option", { name: "处理完成" }).click();
  await expect.poll(() => selected).toBe("success");
  await page.getByRole("row", { name: "查看 ABC-123" }).click();
  await expect(page.getByRole("heading", { name: "Emby 当前标题" })).toBeVisible();
  await expect(page.locator("[data-slot=badge]").filter({ hasText: "已处理" })).toBeVisible();
});

test("works remain usable at mobile width", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");
  const row = page.getByRole("row", { name: "查看 ABC-123" });
  await expect(row).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "状态" })).toHaveCount(1);
  const state = await row.getByText("已处理").boundingBox();
  expect(state!.x + state!.width).toBeLessThanOrEqual(375);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await expect(page.getByRole("group", { name: "查看方式" })).toHaveCount(0);
  await expect(
    page.getByRole("searchbox", { name: "搜索番号或标题" }),
  ).toBeVisible();
});

test("work links move focus to detail and restore the originating link", async ({ page }) => {
  await page.goto("/");
  const link = page.getByRole("link", { name: "Emby 当前标题", exact: true });
  await expect(link).toHaveAttribute("href", "#library/work/1");
  await link.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Emby 当前标题", level: 1 })).toBeFocused();
  await page.getByRole("link", { name: "返回", exact: true }).click();
  await expect(link).toBeFocused();
});

test("settings align with works and configured secrets never submit the mask", async ({
  page,
}) => {
  let body: Record<string, unknown> | undefined;
  await page.route("**/api/settings", (route) => {
    if (route.request().method() === "PUT") {
      body = route.request().postDataJSON();
      return route.fulfill({ json: body });
    }
    return route.fulfill({ json: settings });
  });
  await page.goto("/");
  await page.getByRole("table").waitFor();
  const table = await page.locator("[data-slot=table-container]").boundingBox();
  await page
    .getByRole("navigation")
    .getByRole("link", { name: "设置" })
    .click();
  const key = page.getByLabel("API Key", { exact: true }).first();
  await expect(key).toHaveValue("");
  await expect(key).toHaveAttribute("placeholder", "已保存，可输入新密钥替换");
  await key.focus();
  await expect(key).toHaveValue("");
  const form = await page.locator("form").boundingBox();
  expect(Math.abs(form!.x - table!.x)).toBeLessThan(2);
  expect(form!.width).toBeLessThan(table!.width);
  await expect(page.locator("legend")).toHaveText([
    "Emby",
    "翻译",
    "来源优先级",
  ]);
  await expect(page.locator("details")).toHaveCount(0);
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect.poll(() => body).toBeDefined();
  expect(Object.keys(body!).sort()).toEqual([
    "batch_limit",
    "configured",
    "emby",
    "routes",
    "translation",
  ]);
  expect((body!.emby as Record<string, unknown>).api_key).toBeUndefined();
  expect(JSON.stringify(body)).not.toContain("********");
});

test("start button is stable when mode changes and grid is absent", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("row", { name: "查看 ABC-123" }).waitFor();
  await page.getByRole("combobox", { name: "处理方式" }).click();
  await page
    .getByRole("option", { name: "全部替换", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "开始处理", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "全部替换", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "大图", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "刷新作品列表" }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("row", { name: "查看 ABC-123" })
      .locator("[data-slot=badge]"),
  ).toHaveText("已处理");
});

test("detail next and previous follow current list and return has no icon", async ({
  page,
}) => {
  await page.route("**/api/works/*", (route) => {
    const url = new URL(route.request().url());
    const id = url.pathname.split("/").at(-1)!;
    return route.fulfill({
      json: {
        ...work,
        id,
        code: `ABC-${id}`,
        title: `作品 ${id}`,
        navigation: {
          previous:
            id === "1" ? null : { id: "1", label: "ABC-1", position: 0 },
          next: id === "1" ? { id: "2", label: "ABC-2", position: 1 } : null,
        },
      },
    });
  });
  await page.route("**/api/works?**", (route) =>
    route.fulfill({
      json: {
        items: [{ ...work, id: "1", code: "ABC-1" }],
        total: 2,
        order: [
          { id: "1", label: "ABC-1", position: 0 },
          { id: "2", label: "ABC-2", position: 1 },
        ],
      },
    }),
  );
  await page.goto("/");
  await page.getByRole("row", { name: "查看 ABC-1" }).click();
  await expect(
    page.getByRole("heading", { name: "作品 1", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "上一部" })).toBeDisabled();
  await expect(
    page.getByRole("link", { name: "返回", exact: true }).locator("svg"),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "下一部" }).click();
  await expect(
    page.getByRole("heading", { name: "作品 2", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "下一部" })).toBeDisabled();
  await page.getByRole("button", { name: "上一部" }).click();
  await expect(
    page.getByRole("heading", { name: "作品 1", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("最近成功", { exact: true })).toHaveCount(0);
  await expect(page.getByText(/Item \d/)).toHaveCount(0);
});

test("portraits reserve space and gallery supports buttons and keyboard", async ({
  page,
}) => {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="300"><rect width="200" height="300" fill="#546575"/></svg>';
  await page.route("**/fixture-*", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: svg }),
  );
  await page.route("**/api/works/1", (route) =>
    route.fulfill({
      json: {
        ...work,
        poster: "/fixture-poster",
        backdrops: ["/fixture-cover", "/fixture-still"],
        people: [
          {
            id: "a",
            name: "有头像",
            type: "Actor",
            image: "/fixture-portrait",
          },
          { id: "b", name: "无头像", type: "Actor", image: null },
        ],
      },
    }),
  );
  await page.goto("/#library/work/1");
  await expect(page.getByRole("img", { name: "暂无头像" })).toBeVisible();
  const nameA = await page.getByText("有头像", { exact: true }).boundingBox(),
    nameB = await page.getByText("无头像", { exact: true }).boundingBox();
  expect(Math.abs(nameA!.y - nameB!.y)).toBeLessThan(1);
  await page.getByRole("button", { name: "查看图片 1" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("2 / 3", { exact: true })).toBeVisible();
  const full = await dialog.boundingBox();
  expect(full!.x).toBe(0);
  expect(full!.y).toBe(0);
  expect(full!.width).toBe(page.viewportSize()!.width);
  expect(full!.height).toBe(page.viewportSize()!.height);
  const close = dialog.getByRole("button", { name: "关闭", exact: true });
  const closeBox = await close.boundingBox();
  expect(closeBox!.width).toBeGreaterThanOrEqual(36);
  expect(closeBox!.height).toBeGreaterThanOrEqual(36);
  await page.evaluate(() =>
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
    ),
  );
  await expect(dialog.getByText("2 / 3", { exact: true })).toBeVisible();
  await close.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(dialog.getByText("2 / 3", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "下一张" }).click();
  await expect(dialog.getByText("3 / 3", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "下一张" }).click();
  await expect(dialog.getByText("1 / 3", { exact: true })).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await expect(dialog.getByText("3 / 3", { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 375, height: 812 });
  expect((await dialog.boundingBox())!.width).toBe(375);
  expect((await dialog.boundingBox())!.height).toBe(812);
  await page.evaluate(() => {
    const target = document.querySelector('[aria-label="图片浏览"]')!;
    const point = (x: number) =>
      new Touch({ identifier: 1, target, clientX: x, clientY: 150 });
    target.dispatchEvent(
      new TouchEvent("touchstart", { touches: [point(260)], bubbles: true }),
    );
    target.dispatchEvent(
      new TouchEvent("touchend", {
        changedTouches: [point(80)],
        bubbles: true,
      }),
    );
  });
  await expect(dialog.getByText("1 / 3", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("list", { name: "媒体文件" })).toBeVisible();
});

for (const status of [
  "pending",
  "failed",
  "cancelled",
  "success",
  "rescrape_failed",
  "unsupported",
]) {
  test(`detail ${status} has explicit mode, source and start`, async ({
    page,
  }) => {
    await page.route("**/api/works/1", (route) =>
      route.fulfill({ json: { ...work, status } }),
    );
    let submissions = 0;
    await page.route("**/api/batch", route => {
      if (route.request().method() === "POST") submissions++;
      return route.fulfill({ json: null });
    });
    await page.goto("/#library/work/1");
    await expect(
      page.getByRole("heading", { name: work.title, exact: true }),
    ).toBeVisible();
    const primary = page.getByRole("button", { name: "开始处理", exact: true });
    await expect(primary).toHaveCount(status === "unsupported" ? 0 : 1);
    if (status === "unsupported") {
      await expect(page.getByText("不支持", { exact: true })).toBeVisible();
      await expect(page.getByText("不可处理", { exact: true })).toHaveCount(0);
    }
    if (status !== "unsupported") {
      const mode = page.getByRole("combobox", { name: "处理方式" });
      await expect(mode).toHaveText("补齐元数据");
      await mode.click();
      await page
        .getByRole("option", { name: "全部替换", exact: true })
        .click();
      if (status === "pending") {
        await primary.click();
        const dialog = page.getByRole("dialog", { name: "替换元数据和图片？" });
        await expect(dialog.locator("[data-slot=dialog-description]")).toHaveText(
          "将更新所选 1 部作品及其关联分集并写回 Emby，来源未提供的元数据和背景图会清空，写入失败时可能只保存部分更改。",
        );
        await expect(dialog.getByRole("list")).toHaveCount(0);
        await expect(dialog.getByRole("button", { name: "替换", exact: true })).toBeVisible();
        await expect(dialog.getByRole("button", { name: "取消", exact: true })).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
        expect(submissions).toBe(0);
      }
    }
    await expect(page.getByRole("list", { name: "媒体文件" })).toContainText(
      "/strm/ABC-123.strm",
    );
  });
}

test("source is always visible and can return to automatic", async ({
  page,
}) => {
  await page.goto("/#library/work/1");
  const select = page.getByRole("combobox", { name: "数据来源" });
  await expect(select).toHaveText("自动选择来源");
  await select.click();
  await page.getByRole("option", { name: "JavDB", exact: true }).click();
  await expect(select).toHaveText("JavDB");
  await select.click();
  await page.getByRole("option", { name: "自动选择来源", exact: true }).click();
  await expect(select).toHaveText("自动选择来源");
  await expect(
    page.getByRole("button", { name: "刷新作品", exact: true }),
  ).toHaveCount(0);
});

test("running batch exposes progress and cancellation", async ({ page }) => {
  let cancelled = false;
  await page.route("**/api/batch", (route) =>
    route.fulfill({
      json: {
        id: "batch",
        status: cancelled ? "cancelled" : "running",
        items: [
          {
            id: "1",
            code: "ABC-123",
            status: cancelled ? "cancelled" : "running",
          },
        ],
        current: cancelled ? [] : ["1"],
      },
    }),
  );
  await page.route("**/api/batch/cancel", (route) => {
    cancelled = true;
    return route.fulfill({
      json: {
        id: "batch",
        status: "cancelled",
        items: [
          { id: "1", status: "cancelled", error: "已取消；尚未开始写入" },
        ],
        current: [],
      },
    });
  });
  await page.goto("/");
  await expect(
    page.getByRole("progressbar", { name: "批次进度" }),
  ).toBeVisible();
  const batch = page.getByRole("region", { name: "当前批次" });
  await expect(batch.getByText("当前：ABC-123", { exact: true })).toBeVisible();
  await expect(batch.getByText(/^等待：/)).toHaveCount(0);
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "取消", exact: true }),
  ).toHaveCount(0);
  expect(cancelled).toBe(true);
});

test("an in-flight submission blocks cancellation until its response", async ({ page }) => {
  const running = {
    id: "batch",
    status: "running",
    current: ["1"],
    items: [{ id: "1", status: "running", action: "scrape" }],
  };
  let release!: () => void;
  let received!: () => void;
  const response = new Promise<void>((resolve) => { release = resolve; });
  const submitted = new Promise<void>((resolve) => { received = resolve; });
  await page.route("**/api/batch", async (route) => {
    if (route.request().method() === "POST") {
      received();
      await response;
    }
    await route.fulfill({ json: running });
  });

  await page.goto("/#library/work/1");
  const cancel = page.getByRole("button", { name: "取消", exact: true });
  await expect(cancel).toBeEnabled();
  await page.getByRole("button", { name: "开始处理" }).click();
  await submitted;
  try {
    await expect(cancel).toBeDisabled();
  } finally {
    release();
  }
  await expect(cancel).toBeEnabled();
});

test("batch selection follows the server's item limit", async ({ page }) => {
  await page.route("**/api/settings", (route) =>
    route.fulfill({ json: { ...settings, batch_limit: 1 } }),
  );
  await page.route("**/api/works?**", (route) =>
    route.fulfill({
      json: { items: [work, { ...work, id: "2", code: "ABC-124" }], total: 2 },
    }),
  );

  await page.goto("/");
  await page.getByRole("checkbox", { name: "选择本页" }).click();
  await expect(page.getByText("最多处理 1 部，请减少选择。")).toBeVisible();
  const submit = page.getByRole("button", { name: "开始处理" });
  await expect(submit).toBeDisabled();
  await page.getByRole("checkbox", { name: "选择 ABC-124", exact: true }).click();
  await expect(submit).toBeEnabled();
});

test("progress reports repeated polling failures and recovers", async ({ page }) => {
  let requests = 0;
  let recover = false;
  const batch = { id: "batch", status: "running", current: ["1"], items: [
    { id: "1", code: "ABC-123", status: "running", action: "scrape", source: null },
  ] };
  await page.route("**/api/batch", (route) => {
    requests++;
    return route.fulfill(requests === 1 || recover
      ? { json: batch }
      : { status: 503, json: { detail: "offline" } });
  });
  await page.goto("/");
  const region = page.getByRole("region", { name: "当前批次" });
  await expect.poll(() => requests, { timeout: 6000 }).toBeGreaterThanOrEqual(3);
  await expect(region.getByText("无法更新任务进度")).toHaveCount(0);
  await expect(region.getByText("无法更新任务进度")).toBeVisible({ timeout: 6000 });
  await expect(page.getByText("offline", { exact: true })).toHaveCount(0);
  recover = true;
  await expect(region.getByText("无法更新任务进度")).toHaveCount(0, { timeout: 6000 });
  await expect(region).toContainText("当前：ABC-123");
});

test("stopping waits for active writes and identifies mixed queued work", async ({ page }) => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const items = [
    { id: "1", code: "ABC-123", status: "running", writing: true, action: "scrape", source: null },
    { id: "2", code: "DEF-456", status: "pending", action: "force", source: "javdb" },
  ];
  await page.route("**/api/batch", (route) => route.fulfill({ json: { id: "batch", status: "running", current: ["1"], items } }));
  await page.route("**/api/batch/cancel", async (route) => {
    calls++;
    await pending;
    await route.fulfill({ json: { id: "batch", status: "cancelled", current: [], items: [
      { ...items[0], status: "success" }, { ...items[1], status: "cancelled", error: "已取消，未开始写入" },
    ] } });
  });
  await page.goto("/");
  const progress = page.getByRole("region", { name: "当前批次" });
  await expect(progress).toContainText("等待：DEF-456 · 全部替换 · JavDB");
  await progress.getByRole("button", { name: "取消", exact: true }).click();
  await expect(progress.getByRole("button", { name: "正在停止…" })).toBeDisabled();
  await expect(progress).toContainText("当前写入完成后停止");
  expect(calls).toBe(1);
  release();
  await expect(progress).toContainText("已取消 · 1 成功 · 1 取消");
  await progress.locator("summary").click();
  await expect(progress).toContainText("已取消 · 未开始写入");
  await expect(progress).not.toContainText("已取消 · 已取消");
});

test("completed batch is a compact summary with optional errors", async ({
  page,
}) => {
  await page.route("**/api/batch", (route) =>
    route.fulfill({
      json: {
        id: "batch",
        status: "finished",
        current: [],
        items: [
          { id: "1", status: "success", warnings: [
            "背景图（javbus）：当前网络地区访问受限",
            "背景图（javbus）：当前网络地区访问受限",
            "未获取到封面",
          ] },
          { id: "2", status: "failed", error: "来源暂不可用" },
          { id: "3", status: "skipped", note: "本次来源数据未产生变更" },
          { id: "1", status: "skipped", warnings: ["未获取到新封面"] },
        ],
      },
    }),
  );
  await page.goto("/");
  const batch = page.getByRole("region", { name: "当前批次" });
  await expect(batch).toContainText("处理结束 · 1 成功 · 1 失败 · 2 跳过");
  await expect(batch).not.toContainText("部作品有警告");
  await expect(batch.getByText(/^当前：/)).toHaveCount(0);
  await expect(batch.getByText(/^等待：/)).toHaveCount(0);
  await expect(batch.getByRole("progressbar")).toHaveCount(0);
  await expect(
    batch.getByText("来源暂不可用", { exact: false }),
  ).not.toBeVisible();
  await batch.locator("summary").click();
  await expect(batch).toContainText("来源暂不可用");
  await expect(batch.getByText("警告 · 背景图（javbus）：当前网络地区访问受限", { exact: true })).toHaveCount(1);
  await expect(batch).toContainText("警告 · 未获取到封面");
  await expect(batch).toContainText("跳过 · 本次来源数据未产生变更");
  await expect(batch.getByRole("button", { name: "关闭", exact: true })).toHaveCount(0);
  await expect(batch).toBeVisible();
});

test("initial failures can retry without stale content", async ({ page }) => {
  let fails = true,
    bootFails = true;
  await page.route("**/api/settings", (route) =>
    route.fulfill(
      bootFails
        ? { status: 503, json: { detail: "服务暂不可用" } }
        : { json: settings },
    ),
  );
  await page.route("**/api/works/1", (route) =>
    route.fulfill(
      fails ? { status: 502, json: { detail: "连接失败" } } : { json: work },
    ),
  );
  await page.goto("/");
  await expect(page.getByRole("alert")).toContainText("服务暂不可用");
  bootFails = false;
  await page.getByRole("button", { name: "重试", exact: true }).click();
  await page.getByRole("table").waitFor();
  await page.goto("/#library/work/1");
  await expect(page.getByRole("alert")).toContainText("连接失败");
  fails = false;
  await page.getByRole("button", { name: "重新加载", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: work.title, exact: true }),
  ).toBeVisible();
});

test("key layouts keep aligned controls and contain long content", async ({
  page,
}) => {
  await page.route("**/api/works/1", (route) =>
    route.fulfill({
      json: {
        ...work,
        title: "很长的标题 ".repeat(20),
        original_title: "UnbrokenOriginalTitle".repeat(15),
        studios: ["LongStudioName".repeat(10)],
        media: [
          {
            ...work.media[0],
            path: "/mnt/strm/" + "long-folder/".repeat(12) + "ABC-123.strm",
          },
        ],
      },
    }),
  );
  for (const width of [1440, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await page.getByRole("table").waitFor();
    await expect(page.getByPlaceholder("搜索番号或标题", { exact: true })).toBeVisible();
    const search = await page
      .getByPlaceholder("搜索番号或标题", { exact: true })
      .boundingBox();
    const filter = await page
      .getByRole("combobox", { name: "筛选状态" })
      .boundingBox();
    expect(Math.abs(search!.height - filter!.height)).toBeLessThan(1);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.goto("/#settings");
    await page.getByRole("button", { name: "保存", exact: true }).waitFor();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    const size = await page
      .getByLabel("服务器地址")
      .evaluate((e) => Number.parseFloat(getComputedStyle(e).fontSize));
    expect(size).toBeGreaterThanOrEqual(14);
    await page.goto("/#library/work/1");
    await page.getByRole("list", { name: "媒体文件" }).waitFor();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  }
});

test("image retry bypasses failed cache and a new URL starts cleanly", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(crypto, "randomUUID", { value: undefined });
  });
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="300"><rect width="200" height="300" fill="#66737d"/></svg>';
  let tag = "old";
  const requests: URL[] = [];
  await page.route("**/api/works/1", (route) =>
    route.fulfill({
      json: { ...work, poster: `/api/images/1/Primary/0?tag=${tag}` },
    }),
  );
  await page.route("**/api/images/**", (route) => {
    const url = new URL(route.request().url());
    requests.push(url);
    return url.searchParams.has("retry") ||
      url.searchParams.get("tag") === "new"
      ? route.fulfill({ contentType: "image/svg+xml", body: svg })
      : route.fulfill({
          contentType: "image/png",
          headers: { "Cache-Control": "max-age=3600" },
          body: "invalid image",
        });
  });
  await page.goto("/#library/work/1");
  await page.getByRole("button", { name: "查看封面" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("alert")).toHaveText("图片加载失败");
  await expect(dialog.getByRole("button", { name: "上一张" })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "下一张" })).toBeDisabled();
  const retry = dialog.getByRole("button", { name: "重试加载图片" });
  await retry.focus();
  await page.keyboard.press("Enter");
  await expect(
    dialog.getByRole("img", { name: "封面", exact: true }),
  ).toBeVisible();
  expect(
    requests.some(
      (url) =>
        url.searchParams.get("tag") === "old" && url.searchParams.has("retry"),
    ),
  ).toBe(true);
  await page.keyboard.press("Escape");
  tag = "new";
  await page.getByRole("link", { name: "返回", exact: true }).click();
  await page.getByRole("row", { name: "查看 ABC-123" }).click();
  await expect(
    page.getByRole("img", { name: "封面", exact: true }),
  ).toBeVisible();
  expect(requests.at(-1)!.searchParams.get("tag")).toBe("new");
  expect(requests.at(-1)!.searchParams.has("retry")).toBe(false);
});

test("Shift selects a range of eligible works in display order", async ({ page }) => {
  await page.route("**/api/works?**", (route) =>
    route.fulfill({ json: {
      items: ["1", "2", "3", "4"].map((id) => ({
        ...work, id, code: `ABC-00${id}`, status: id === "2" ? "unsupported" : "pending",
      })),
      total: 4,
    } }),
  );
  const checkbox = (id: number) =>
    page.getByRole("checkbox", { name: `选择 ABC-00${id}`, exact: true });
  await page.goto("/");
  await checkbox(4).click();
  await checkbox(1).click({ modifiers: ["Shift"] });
  await expect(checkbox(3)).toBeChecked();
  await expect(checkbox(2)).toBeDisabled();
  await expect(checkbox(2)).not.toBeChecked();
  await expect(page.getByText("· 选中 3", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "清除选择" }).click();
  await checkbox(3).click({ modifiers: ["Shift"] });
  await expect(page.getByText("· 选中 1", { exact: true })).toBeVisible();
  await checkbox(4).press("Space");
  await expect(checkbox(4)).toBeChecked();
});

test("work count hierarchy and invalid source order", async ({ page }) => {
  await page.goto("/");
  const count = page.getByText("1 部作品", { exact: true });
  await expect(count).toBeVisible();
  expect(await count.evaluate((e) => getComputedStyle(e).fontSize)).toBe(
    "16px",
  );
  await page.getByRole("checkbox", { name: "选择本页" }).click();
  const selected = page.getByText(" · 选中 1", { exact: true });
  expect(await selected.evaluate((e) => getComputedStyle(e).fontSize)).toBe(
    "14px",
  );
  await page
    .getByRole("navigation")
    .getByRole("link", { name: "设置" })
    .click();
  let saves = 0;
  await page.route("**/api/settings", (route) => {
    saves++;
    return route.fulfill({ json: settings });
  });
  await page.getByLabel("有码", { exact: true }).fill("avsox");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText("AVSOX 不支持有码作品");
  await page.getByLabel("有码", { exact: true }).fill("dmm,dmm");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText("有码来源无效");
  expect(saves).toBe(0);
});

for (const [status, expected] of [
  ["success", "scrape"],
  ["success", "force"],
  ["failed", "scrape"],
] as const) {
  test(`detail ${status} executes ${expected} and reloads`, async ({
    page,
  }) => {
    let body: Record<string, unknown> | undefined;
    let changed = false;
    await page.route("**/api/works/1", (route) =>
      route.fulfill({
        json: {
          ...work,
          status,
          title: changed ? "最新数据" : work.title,
        },
      }),
    );
    await page.route("**/api/batch", (route) => {
      if (route.request().method() !== "POST")
        return route.fulfill({ json: null });
      body = route.request().postDataJSON();
      changed = true;
      return route.fulfill({
        json: {
          id: "b",
          status: "finished",
          items: [{ id: "1", status: "success" }],
          current: [],
        },
      });
    });
    await page.goto("/#library/work/1");
    await page.getByRole("combobox", { name: "数据来源" }).click();
    await page.getByRole("option", { name: "JavDB", exact: true }).click();
    if (expected === "force") {
      await page.getByRole("combobox", { name: "处理方式" }).click();
      await page
        .getByRole("option", { name: "全部替换", exact: true })
        .click();
    }
    await page.getByRole("button", { name: "开始处理", exact: true }).click();
    if (expected === "force")
      await page.getByRole("button", { name: "替换", exact: true }).click();
    await expect.poll(() => body).toBeDefined();
    expect(body).toMatchObject({
      action: expected,
      source: "javdb",
      confirmed: expected === "force",
    });
    await expect(
      page.getByRole("heading", { name: "最新数据", exact: true }),
    ).toBeVisible();
  });
}

test("settings automatically restores libraries; failed reload preserves selection", async ({
  page,
}) => {
  let failure = false;
  let saved: Record<string, unknown> | undefined;
  await page.route("**/api/settings/libraries", (route) =>
    route.fulfill(
      failure
        ? { status: 502, json: { detail: "连接失败" } }
        : {
            json: [
              { id: "lib", name: "电影" },
              { id: "other", name: "其他" },
            ],
          },
    ),
  );
  await page.route("**/api/settings", (route) => {
    if (route.request().method() === "PUT") {
      saved = route.request().postDataJSON();
      return route.fulfill({ json: saved });
    }
    return route.fulfill({ json: settings });
  });
  await page.goto("/#settings");
  await expect(
    page.getByRole("checkbox", { name: "电影", exact: true }),
  ).toBeChecked();
  await expect(
    page.getByRole("checkbox", { name: "其他", exact: true }),
  ).not.toBeChecked();
  failure = true;
  await page.getByRole("button", { name: "连接", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText("连接失败");
  await expect(
    page.getByRole("checkbox", { name: "电影", exact: true }),
  ).toBeChecked();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect.poll(() => saved).toBeDefined();
  expect((saved!.emby as typeof settings.emby).library_ids).toEqual(["lib"]);
  await expect(page.getByText("按顺序查询，命中即停止")).toHaveCount(0);
});

test("crop failure allows explicit source acquisition retry", async ({
  page,
}) => {
  await page.route("**/api/works/1/crop/**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/source")) {
      return route.fulfill({
        status: 502,
        json: { detail: "无法获取原图，请检查 Emby 背景图或数据来源" },
      });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto("/#library/work/1");
  await page.getByRole("button", { name: "裁剪封面", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("alert")).toHaveText("无法获取原图，请检查 Emby 背景图或数据来源");
  await expect(
    dialog.getByRole("button", { name: "获取来源原图", exact: true }),
  ).toBeEnabled();
});

test("both pages share queued progress and completed detail refreshes", async ({
  page,
}) => {
  let batch = {
    id: "queue",
    status: "running",
    current: ["2"],
    items: [{ id: "2", code: "DEF-456", status: "running" }],
  };
  let submitted: Record<string, unknown> | undefined;
  await page.route("**/api/batch", (route) => {
    if (route.request().method() === "POST") {
      submitted = route.request().postDataJSON();
      batch.items.push({ id: "1", code: "ABC-123", status: "pending" });
    }
    return route.fulfill({ json: batch });
  });
  await page.route("**/api/works/1", (route) =>
    route.fulfill({
      json: {
        ...work,
        status: batch.status === "finished" ? "success" : "failed",
        error: batch.status === "finished" ? null : "上次处理失败",
        title: batch.status === "finished" ? "已更新的作品" : work.title,
      },
    }),
  );
  await page.goto("/");
  const progress = page.getByRole("region", { name: "当前批次" });
  await expect(progress).toContainText("当前：DEF-456");
  const cancel = await progress
    .getByRole("button", { name: "取消", exact: true })
    .boundingBox();
  const box = await progress.boundingBox();
  expect(cancel!.x).toBeGreaterThan(box!.x);
  expect(cancel!.x + cancel!.width).toBeLessThan(box!.x + box!.width);
  await page
    .getByRole("checkbox", { name: "选择 ABC-123", exact: true })
    .check();
  await page.getByRole("button", { name: "开始处理", exact: true }).click();
  await expect(progress).toContainText("等待：ABC-123");
  await expect(progress.getByText("当前：DEF-456", { exact: true })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "选择 ABC-123", exact: true })).not.toBeChecked();
  expect(submitted).toMatchObject({ ids: ["1"], action: "scrape" });
  const listProgress = await progress.boundingBox();
  await page.getByRole("row", { name: "查看 ABC-123" }).click();
  await expect(progress.getByRole("progressbar")).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("上次处理失败");
  batch.current = ["1"];
  batch.items = batch.items.map(item => item.id === "1" ? { ...item, status: "running" } : { ...item, status: "success" });
  await expect(page.getByRole("button", { name: "裁剪封面", exact: true })).toBeDisabled();
  await expect(page.getByRole("alert")).toHaveCount(0);
  const detailProgress = await progress.boundingBox();
  expect(Math.abs(listProgress!.y - detailProgress!.y)).toBeLessThan(1);
  await expect(
    page.getByRole("button", { name: "开始处理", exact: true }),
  ).toBeEnabled();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await expect(progress.getByText("当前：ABC-123", { exact: true })).toHaveCSS(
    "-webkit-line-clamp",
    "2",
  );
  batch = {
    ...batch,
    status: "finished",
    current: [],
    items: batch.items.map((i) => ({ ...i, status: "success" })),
  };
  await expect(
    page.getByRole("heading", { name: "已更新的作品" }),
  ).toBeVisible();
  await expect(progress).toContainText("2 成功");
  await expect(progress.getByText(/^当前：/)).toHaveCount(0);
  await expect(progress.getByText(/^等待：/)).toHaveCount(0);
  await expect(progress.getByRole("button", { name: "关闭", exact: true })).toHaveCount(0);
});

test("source cover replaces crop only on success and failed acquisition remains savable", async ({ page }) => {
  let acquisitions = 0, uploads = 0;
  let finished = false;
  await page.route("**/api/batch", (route) => route.fulfill({ json: finished
    ? { id: "other", status: "finished", current: [], items: [{ id: "2", status: "success" }] }
    : null }));
  await page.route("**/api/works/1", (route) => route.fulfill({
    json: { ...work, title: finished ? "已刷新作品" : work.title },
  }));
  await page.route("**/api/works/1/crop/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/source")) {
      acquisitions++;
      expect(url.searchParams.get("fetch_source")).toBe(acquisitions === 1 ? null : "true");
      expect(url.searchParams.has("source")).toBe(false);
      if (acquisitions === 3) return route.fulfill({ status: 502, json: { detail: "来源暂不可用" } });
      return route.fulfill({ json: { token: `session${acquisitions}`, box: [0, 0, 60, 90], width: 120, height: 90, preview: "" } });
    }
    if (url.pathname.endsWith("/image")) return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="90"/>' });
    if (url.pathname.endsWith("/apply")) uploads++;
    return route.fulfill({ json: { success: true } });
  });
  await page.goto('/#library/work/1');
  await page.getByRole('button', { name: '裁剪封面' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('img', { name: '裁剪原图' })).toHaveAttribute('src', /session1/);
  await dialog.getByRole('button', { name: '获取来源原图' }).click();
  await expect(dialog.getByRole('img', { name: '裁剪原图' })).toHaveAttribute('src', /session2/);
  expect(uploads).toBe(0);
  await dialog.getByRole('button', { name: '获取来源原图' }).click();
  await expect(dialog.getByRole('alert')).toContainText('来源暂不可用');
  await expect(dialog.getByRole('img', { name: '裁剪原图' })).toHaveAttribute('src', /session2/);
  finished = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByText("已刷新作品", { exact: true })).toBeVisible();
  await expect(dialog.getByRole('img', { name: '裁剪原图' })).toHaveAttribute('src', /session2/);
  expect(acquisitions).toBe(3);
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(uploads).toBe(1);
});

test("idle page discovers external batch on focus and refresh without idle polling", async ({ page }) => {
  let requests = 0, listings = 0;
  await page.route("**/api/works?**", route => {
    listings++;
    return route.fulfill({ json: { items: [work], total: 1 } });
  });
  let external: object | null = null;
  await page.route('**/api/batch', route => {
    requests++;
    return route.fulfill({ json: external });
  });
  await page.goto('/');
  await expect(page.getByRole('row', { name: '查看 ABC-123' })).toBeVisible();
  const initial = requests;
  await page.waitForTimeout(1700);
  expect(requests).toBe(initial);
  external = { id: 'external', status: 'running', current: ['1'], items: [{ id: '1', code: 'ABC-123', action: 'scrape', source: null, status: 'running' }] };
  await page.evaluate(() => {
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.getByRole('button', { name: '取消', exact: true })).toBeVisible();
  expect(requests).toBe(initial + 1);
  external = { id: 'external', status: 'finished', current: [], items: [{ id: '1', action: 'scrape', source: null, status: 'success' }] };
  await expect(page.getByLabel('当前批次')).toContainText('1 成功');
  await expect(page.getByRole('row', { name: '查看 ABC-123' })).toBeVisible();
  const before = listings;
  external = { id: 'another', status: 'finished', current: [], items: [] };
  await page.getByRole('button', { name: '刷新作品列表' }).click();
  await expect.poll(() => requests).toBeGreaterThan(initial + 2);
  await expect.poll(() => listings).toBe(before + 1);
  await expect(page.getByRole('row', { name: '查看 ABC-123' })).toBeVisible();
  expect(listings).toBe(before + 1);
});

test("late batch synchronization cannot replace a newly submitted batch", async ({ page }) => {
  let reads = 0;
  let release: (() => Promise<void>) | undefined;
  const running = { id: 'new', status: 'running', current: ['1'], items: [{ id: '1', code: 'ABC-123', action: 'scrape', source: null, status: 'running' }] };
  await page.route('**/api/batch', async route => {
    if (route.request().method() === 'POST') return route.fulfill({ json: running });
    reads++;
    if (reads === 2) {
      await new Promise<void>(resolve => {
        release = async () => {
          await route.fulfill({ json: { id: 'old', status: 'finished', current: [], items: [] } });
          resolve();
        };
      });
      return;
    }
    await route.fulfill({ json: reads === 1 ? null : { ...running, status: 'finished', current: [], items: running.items.map(item => ({ ...item, status: 'success' })) } });
  });
  await page.goto('/');
  await expect(page.getByRole('row', { name: '查看 ABC-123' })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(() => !!release).toBe(true);
  await page.getByRole('checkbox', { name: '选择 ABC-123', exact: true }).click();
  await page.getByRole('button', { name: '开始处理', exact: true }).click();
  await expect(page.getByRole('button', { name: '取消', exact: true })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(() => reads).toBe(3);
  await expect(page.getByLabel('当前批次')).toContainText('1 成功');
  await release!();
  await expect(page.getByLabel('当前批次')).toContainText('1 成功');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(() => reads).toBe(4);
});

test("resuming crop clears source errors and retains actual preview failures", async ({ page }) => {
  let sourceReads = 0, previews = 0, uploads = 0;
  let failPreview = false;
  const crop = { token: "session", box: [20, 0, 60, 90], width: 120, height: 90, preview: "" };
  await page.route("**/api/works/1/crop/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/source")) {
      if (++sourceReads > 1)
        return route.fulfill({ status: 502, json: { detail: "来源暂不可用" } });
      return route.fulfill({ json: crop });
    }
    if (path.endsWith("/image"))
      return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="90"/>' });
    if (path.endsWith("/preview")) {
      previews++;
      if (failPreview)
        return route.fulfill({ status: 400, json: { detail: "预览失败" } });
      return route.fulfill({ json: { ...crop, box: route.request().postDataJSON().box || crop.box } });
    }
    if (path.endsWith("/apply") && ++uploads === 1)
      return route.fulfill({ status: 502, json: { detail: "Emby 请求超时" } });
    return route.fulfill({ json: { success: true } });
  });
  await page.goto("/#library/work/1");
  await page.getByRole("button", { name: "裁剪封面", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const source = dialog.getByRole("button", { name: "获取来源原图" });
  const save = dialog.getByRole("button", { name: "保存", exact: true });
  await expect(dialog.getByRole("img", { name: "裁剪原图" })).toBeVisible();
  await source.click();
  await expect(dialog.getByRole("alert")).toHaveText("来源暂不可用");
  const bounds = await dialog.locator(".ReactCrop__crop-selection").boundingBox();
  if (!bounds) throw new Error("Crop selection missing");
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width / 2 + 10, bounds.y + bounds.height / 2, { steps: 5 });
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await page.mouse.up();
  await expect.poll(() => previews).toBeGreaterThan(0);
  await expect(save).toBeEnabled();
  for (const name of ["自动裁剪", "重置选框"]) {
    await source.click();
    await expect(dialog.getByRole("alert")).toHaveText("来源暂不可用");
    await dialog.getByRole("button", { name, exact: true }).click();
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await expect(save).toBeEnabled();
  }
  failPreview = true;
  await dialog.getByRole("button", { name: "自动裁剪", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText("预览失败");
  await expect(save).toBeDisabled();
  failPreview = false;
  await dialog.getByRole("button", { name: "重置选框", exact: true }).click();
  await expect(save).toBeEnabled();
  await save.click();
  await expect(dialog.getByRole("alert")).toHaveText("封面保存失败：Emby 请求超时");
  await expect(save).toBeEnabled();
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(uploads).toBe(2);
});

test("finished batch does not override live work status", async ({ page }) => {
  await page.route("**/api/batch", route => route.fulfill({ json: {
    id: "old-server", status: "finished", current: [],
    items: [{ id: "1", status: "failed", error: "旧批次错误", action: "scrape", source: null }],
  } }));
  await page.goto("/");
  const row = page.getByRole("row", { name: "查看 ABC-123" });
  await expect(row.locator("[data-slot=badge]")).toHaveText("已处理");
  await expect(row.locator("[data-slot=badge]")).not.toHaveAttribute("title");
  await page.getByRole("button", { name: "刷新作品列表" }).click();
  await expect(row.locator("[data-slot=badge]")).toHaveText("已处理");
  await expect(row.locator("[data-slot=badge]")).not.toHaveAttribute("title");
});

test("running batch pairs failure status with current error and prioritizes active items", async ({ page }) => {
  await page.route("**/api/works?**", route => route.fulfill({ json: {
    items: [
      { ...work, status: "failed", error: "上次来源失败" },
      { ...work, id: "2", code: "ABC-124", status: "pending" },
    ], total: 2,
  } }));
  await page.route("**/api/batch", route => route.fulfill({ json: {
    id: "current", status: "running", current: ["2"], items: [
      { id: "1", status: "failed", error: "本次 Emby 连接中断", action: "scrape", source: null },
      { id: "2", status: "running", action: "scrape", source: null },
    ],
  } }));
  await page.goto("/");
  const batch = page.getByRole("region", { name: "当前批次" });
  await expect(batch.getByText("处理中 · 1/2 · 1 失败", { exact: true })).toBeVisible();

  const failed = page.getByRole("row", { name: "查看 ABC-123" }).locator("[data-slot=badge]");
  await expect(failed).toHaveText("失败");
  await expect(failed).toHaveAttribute("title", "本次 Emby 连接中断");
  await expect(page.getByRole("row", { name: "查看 ABC-124" }).locator("[data-slot=badge]")).toHaveText("处理中");
});

test("retry clears old failure tooltip while running and after success before list refresh", async ({ page }) => {
  let started = false, workReads = 0;
  let batch = {
    id: "retry", status: "running", current: ["1"], items: [
      { id: "1", code: "ABC-123", status: "running", action: "scrape", source: null },
      { id: "2", code: "ABC-124", status: "pending", action: "scrape", source: null },
    ],
  };
  await page.route("**/api/works?**", route => {
    workReads++;
    return route.fulfill({ json: {
      items: [{ ...work, status: "failed", error: "上次来源失败" }], total: 1,
    } });
  });
  await page.route("**/api/batch", route => {
    if (route.request().method() === "POST") started = true;
    return route.fulfill({ json: started ? batch : null });
  });
  await page.goto("/");
  const badge = page.getByRole("row", { name: "查看 ABC-123" }).locator("[data-slot=badge]");
  await expect(badge).toHaveText("失败");
  await expect(badge).toHaveAttribute("title", "上次来源失败");
  const initialReads = workReads;
  await page.getByRole("checkbox", { name: "选择 ABC-123", exact: true }).click();
  await page.getByRole("button", { name: "开始处理", exact: true }).click();
  await expect(badge).toHaveText("处理中");
  await expect(badge).not.toHaveAttribute("title");
  batch = { ...batch, current: ["2"], items: batch.items.map(item => ({
    ...item, status: item.id === "1" ? "success" : "running",
  })) };
  await expect(badge).toHaveText("已处理");
  await expect(badge).not.toHaveAttribute("title");
  expect(workReads).toBe(initialReads);
});

test("detail consistently shows empty metadata without duplicate rows", async ({ page }) => {
  await page.route("**/api/works/1", route => route.fulfill({ json: {
    ...work, original_title: null, plot: null,
  } }));
  await page.goto("/#library/work/1");
  await expect(page.locator("dl dt")).toHaveText(["发行日期", "制作商", "类型", "标签"]);
  await expect(page.locator("dl dd")).toHaveText(["—", "—", "—", "—"]);
  await expect(page.getByText("原始标题：—", { exact: true })).toBeVisible();
  for (const title of ["简介", "人物"]) {
    const section = page.locator("section").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
    await expect(section).toContainText("—");
    await expect(section.getByRole("heading")).toHaveCount(1);
  }
});

test("detail shows identical original title and populated fields with existing person cards", async ({ page }) => {
  await page.route("**/api/works/1", route => route.fulfill({ json: {
    ...work, original_title: work.title, year: 2024, studios: ["制作商一"], genres: ["类型一"], tags: ["标签一"],
    people: [{ id: "p", name: "演员一", type: "Actor", image: null }],
  } }));
  await page.goto("/#library/work/1");
  await expect(page.getByText(`原始标题：${work.title}`, { exact: true })).toBeVisible();
  await expect(page.locator("dl dd")).toHaveText(["2024", "制作商一", "类型一", "标签一"]);
  await expect(page.getByText(work.plot, { exact: true })).toBeVisible();
  await expect(page.getByText("演员一", { exact: true })).toHaveCount(1);
  await expect(page.getByRole("img", { name: "暂无头像" })).toBeVisible();
});

test("version column only shows filename attributes regardless of media source count", async ({ page }) => {
  const versions = [
    {},
    { subtitles: true },
    { uncensored: true },
    { subtitles: true, uncensored: true },
    { part: 1 },
    { subtitles: true, part: 1 },
    { subtitles: true, uncensored: true, part: 1 },
    { ai_uncensored: true },
    { subtitles: true, ai_uncensored: true },
    { subtitles: true, uncensored: true, ai_uncensored: true, part: 1 },
  ];
  const labels = [
    "", "字幕", "无码破解", "字幕 · 无码破解", "分集", "字幕 · 分集", "字幕 · 无码破解 · 分集",
    "AI 破解", "字幕 · AI 破解", "字幕 · 无码破解 · AI 破解 · 分集",
  ];
  await page.route("**/api/works?**", (route) => route.fulfill({ json: {
    items: versions.map((attributes, index) => ({
      ...work, id: String(index + 1), code: `ABC-${index + 1}`,
      media: [work.media[0], { ...work.media[0], ...attributes }],
    })), total: versions.length,
  }}));
  await page.goto("/");
  for (const [index, label] of labels.entries()) {
    await expect(page.getByRole("row", { name: `查看 ABC-${index + 1}`, exact: true }).getByRole("cell").nth(4)).toHaveText(label);
  }
  await expect(page.getByText(/\d+ 个版本/)).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  const version = page.getByRole("row", { name: "查看 ABC-10", exact: true }).getByRole("cell").nth(4);
  expect(await version.evaluate(cell => cell.scrollWidth <= cell.clientWidth)).toBe(true);

  await page.route("**/api/works/1", route => route.fulfill({ json: {
    ...work,
    media: [{ path: "/strm/ABC-123-LTX-C.strm", filename: "ABC-123-LTX-C.strm", ...versions[8] }],
  } }));
  await page.goto("/#library/work/1");
  await expect(page.getByRole("list", { name: "媒体文件" }).getByText("字幕 · AI 破解", { exact: true })).toBeVisible();
});

test("cancelling batch from server disables actions across reload", async ({ page }) => {
  await page.route("**/api/batch", (route) =>
    route.fulfill({
      json: {
        id: "batch",
        status: "running",
        cancelling: true,
        current: ["1"],
        items: [
          {
            id: "1",
            code: "ABC-123",
            status: "running",
            writing: true,
            action: "scrape",
            source: null,
          },
        ],
      },
    }),
  );
  await page.goto("/");
  const progress = page.getByRole("region", { name: "当前批次" });
  await expect(progress.getByRole("button", { name: "正在停止…" })).toBeDisabled();
  await expect(progress).toContainText("当前写入完成后停止");
  await page.getByRole("checkbox", { name: "选择 ABC-123", exact: true }).check();
  await expect(page.getByRole("button", { name: "开始处理", exact: true })).toBeDisabled();
});

test("settings independent lanes do not cancel auto-connect when testing translation", async ({ page }) => {
  let releaseLibraries!: () => void;
  const librariesGate = new Promise<void>((resolve) => {
    releaseLibraries = resolve;
  });
  let librariesAborted = false;
  page.on("requestfailed", (req) => {
    if (req.url().includes("/api/settings/libraries")) librariesAborted = true;
  });
  await page.route("**/api/settings/libraries", async (route) => {
    await librariesGate;
    await route.fulfill({ json: [{ id: "lib", name: "电影" }] }).catch(() => {});
  });
  await page.route("**/api/settings/test/translation", (route) =>
    route.fulfill({ json: { valid: true, sample: "译文", error: "" } }),
  );
  await page.goto("/#settings");
  await page.getByRole("button", { name: "测试", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("测试通过");
  releaseLibraries();
  await expect(page.getByRole("checkbox", { name: "电影", exact: true })).toBeVisible();
  expect(librariesAborted).toBe(false);
});

test("detail background refresh failure preserves loaded work while showing reload alert", async ({ page }) => {
  let fails = false;
  await page.route("**/api/works/1", (route) =>
    fails
      ? route.fulfill({ status: 502, json: { detail: "后台刷新失败" } })
      : route.fulfill({ json: work }),
  );
  await page.route("**/api/batch", (route) =>
    route.fulfill({
      json: fails
        ? { id: "b1", status: "finished", current: [], items: [{ id: "1", status: "success", action: "scrape", source: null }] }
        : null,
    }),
  );
  await page.goto("/#library/work/1");
  await expect(page.getByRole("heading", { name: work.title, exact: true })).toBeVisible();
  fails = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("alert")).toContainText("后台刷新失败");
  await expect(page.getByRole("button", { name: "重新加载", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: work.title, exact: true })).toBeVisible();
});

test("version filter sits left of status filter, combines queries, persists and resets", async ({
  page,
}) => {
  const requests: URL[] = [];
  const items = [
    {
      ...work,
      id: "1",
      code: "ABC-001",
      title: "字幕作品",
      status: "pending",
      media: [{ ...work.media[0], subtitles: true, uncensored: false, ai_uncensored: false, part: null as number | null }],
    },
    {
      ...work,
      id: "2",
      code: "ABC-002",
      title: "AI 破解作品",
      status: "success",
      media: [{ ...work.media[0], subtitles: true, uncensored: false, ai_uncensored: true, part: 1 }],
    },
  ];
  await page.route("**/api/works?**", (route) => {
    const url = new URL(route.request().url());
    requests.push(url);
    const version = url.searchParams.get("version") || "";
    const status = url.searchParams.get("status") || "";
    const filtered = items.filter(
      (item) =>
        (!status || item.status === status) &&
        (!version ||
          (version === "subtitles" && item.media.some((m) => m.subtitles)) ||
          (version === "uncensored" && item.media.some((m) => m.uncensored)) ||
          (version === "ai_uncensored" && item.media.some((m) => m.ai_uncensored)) ||
          (version === "part" && item.media.some((m) => m.part))),
    );
    return route.fulfill({ json: { items: filtered, total: filtered.length, order: [] } });
  });
  await page.route("**/api/works/2", (route) => route.fulfill({ json: items[1] }));
  await page.goto("/");
  await page.getByRole("table").waitFor();

  const versionSelect = page.getByRole("combobox", { name: "筛选版本" });
  const statusSelect = page.getByRole("combobox", { name: "筛选状态" });
  const searchBox = page.getByPlaceholder("搜索番号或标题", { exact: true });
  const versionBox = await versionSelect.boundingBox();
  const statusBox = await statusSelect.boundingBox();
  const searchBoxRect = await searchBox.boundingBox();
  expect(versionBox!.x + versionBox!.width).toBeLessThanOrEqual(statusBox!.x);
  expect(Math.abs(versionBox!.y - statusBox!.y)).toBeLessThan(1);
  expect(Math.abs(versionBox!.height - statusBox!.height)).toBeLessThan(1);
  expect(Math.abs(versionBox!.height - searchBoxRect!.height)).toBeLessThan(1);

  await versionSelect.click();
  await expect(page.getByRole("option", { name: "全部版本", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "字幕", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "无码破解", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "AI 破解", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "分集", exact: true })).toBeVisible();
  await page.getByRole("option", { name: "AI 破解", exact: true }).click();
  await expect.poll(() => requests.at(-1)?.searchParams.get("version")).toBe("ai_uncensored");
  expect(requests.at(-1)?.searchParams.get("offset")).toBe("0");
  await expect(page.getByRole("row", { name: "查看 ABC-002" })).toBeVisible();
  await expect(page.getByRole("row", { name: "查看 ABC-001" })).toHaveCount(0);

  await statusSelect.click();
  await page.getByRole("option", { name: "处理完成", exact: true }).click();
  await expect.poll(() => requests.at(-1)?.searchParams.get("status")).toBe("success");
  expect(requests.at(-1)?.searchParams.get("version")).toBe("ai_uncensored");

  await page.getByRole("row", { name: "查看 ABC-002" }).click();
  await page.getByRole("link", { name: "返回", exact: true }).click();
  await expect(versionSelect).toHaveText("AI 破解");
  await expect(statusSelect).toHaveText("处理完成");

  await versionSelect.click();
  await page.getByRole("option", { name: "无码破解", exact: true }).click();
  await expect(page.getByText("未找到匹配作品")).toBeVisible();
  await page.getByRole("button", { name: "清除搜索和筛选" }).click();
  await expect(versionSelect).toHaveText("全部版本");
  await expect(statusSelect).toHaveText("全部作品");
  await expect(page.getByRole("row", { name: "查看 ABC-001" })).toBeVisible();

  await page.setViewportSize({ width: 375, height: 812 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);
});
