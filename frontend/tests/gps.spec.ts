import { test, expect, type Page } from "@playwright/test";

// Real hooks and components, with deterministic GPS/network edges.
async function mount(page: Page, attendance = false) {
  await page.goto("/privacy");
  await page.evaluate(async (attendance) => {
    const w = window as any;
    const load = (path: string) => import(/* @vite-ignore */ path);
    const React = (await load("/node_modules/.vite/deps/react.js")).default;
    const { createRoot } = (
      await load("/node_modules/.vite/deps/react-dom_client.js")
    ).default;
    const { useLocation } = await load(
      "/src/components/LocationDisclosure.tsx",
    );
    const { Attendance } = await load("/src/features/Attendance.tsx");
    const host = document.createElement("div");
    host.id = "gps-harness";
    document.body.append(host);
    w.gpsRoot = createRoot(host);
    function Harness() {
      const gps = useLocation();
      const [error, setError] = React.useState("");
      w.gps = gps;
      const run = async (work: () => Promise<void>) => {
        setError("");
        try {
          await work();
        } catch (e) {
          setError((e as Error).message);
        }
      };
      return React.createElement(
        React.Fragment,
        null,
        React.createElement("p", { "data-testid": "gps-message" }, gps.message),
        error && React.createElement("p", { role: "alert" }, error),
        attendance &&
          React.createElement(Attendance, {
            profile: { tenant: { id: "tenant" }, user: { id: "employee" } },
            run,
            locate: async (options: any) => {
              const fix = await gps.locate(options);
              if (w.expireBeforeSubmit) {
                w.expireBeforeSubmit = false;
                const clock = Date.now;
                Date.now = () => clock() + 61000;
              }
              return fix;
            },
            onLocationError: gps.reportError,
          }),
        gps.modal,
      );
    }
    w.gpsRoot.render(React.createElement(Harness));
  }, attendance);
  await expect(page.getByTestId("gps-message")).toBeVisible();
}
async function gpsStub(page: Page, accuracy = 5) {
  await page.evaluate((accuracy) => {
    const w = window as any;
    w.gpsCalls = 0;
    w.gpsAccuracy = accuracy;
    w.events ||= [];
    Object.defineProperty(navigator.geolocation, "getCurrentPosition", {
      configurable: true,
      value: (success: any, failure: any, options: any) => {
        w.gpsCalls++;
        w.events.push("gps");
        w.gpsOptions = options;
        const fix = {
          timestamp: Date.now() + (w.gpsTimeOffset || 0),
          coords: { latitude: 11.3, longitude: 77.7, accuracy: w.gpsAccuracy },
        };
        if (w.gpsError) failure({ code: w.gpsError });
        else if (w.deferGPS) w.finishGPS = () => success(fix);
        else success(fix);
      },
    });
  }, accuracy);
}
for (const scenario of [
  "low_accuracy",
  "stale_fix",
  "timeout",
  "permission_denied",
] as const) {
  test(`bounded foreground acquisition: ${scenario}`, async ({ page }) => {
    await page.goto("/privacy");
    await gpsStub(page, scenario === "low_accuracy" ? 87 : 5);
    const result = await page.evaluate(async (scenario) => {
      const w = window as any;
      if (scenario === "stale_fix") w.gpsTimeOffset = -61000;
      if (scenario === "timeout") w.gpsError = 3;
      if (scenario === "permission_denied") w.gpsError = 1;
      const path = "/src/native/runtime.ts";
      const runtime = await import(/* @vite-ignore */ path);
      try {
        await runtime.freshPosition();
        return null;
      } catch (e: any) {
        return {
          code: e.code,
          message: e.message,
          calls: w.gpsCalls,
          options: w.gpsOptions,
        };
      }
    }, scenario);
    expect(result?.code).toBe(scenario);
    expect(result?.calls).toBe(scenario === "permission_denied" ? 1 : 3);
    expect(result?.options).toEqual({
      enableHighAccuracy: true,
      maximumAge: 0,
      timeout: 15000,
    });
    if (scenario === "low_accuracy")
      expect(result?.message).toContain("±87 m; required: ±50 m");
  });
}
test("poor first fix is reacquired and office fence includes accuracy", async ({
  page,
}) => {
  await page.goto("/privacy");
  const result = await page.evaluate(async () => {
    const path = "/src/native/runtime.ts";
    const { freshPosition, checkFence } = await import(/* @vite-ignore */ path);
    let calls = 0;
    Object.defineProperty(navigator.geolocation, "getCurrentPosition", {
      value: (success: any) => {
        calls++;
        success({
          timestamp: Date.now(),
          coords: {
            latitude: 11.3,
            longitude: 77.7,
            accuracy: calls === 1 ? 100 : 20,
          },
        });
      },
    });
    const fix = await freshPosition();
    try {
      checkFence(fix, { lat: 11.30036, lng: 77.7, radius_m: 50 });
    } catch (e: any) {
      return {
        calls,
        accuracy: fix.coords.accuracy,
        code: e.code,
        message: e.message,
      };
    }
  });
  expect(result).toMatchObject({
    calls: 2,
    accuracy: 20,
    code: "outside_fence",
  });
  expect(result?.message).toMatch(
    /distance 40\.0 m \+ accuracy ±20\.0 m exceeds the 50 m radius/,
  );
});
test("concurrent disclosure, duplicate Agree and cancellation settle safely", async ({
  page,
}) => {
  let consents = 0;
  await page.route("**/api/v1/me/location-consent", async (route) => {
    consents++;
    await route.fulfill({ json: {} });
  });
  await mount(page);
  await gpsStub(page);
  await page.evaluate(() => {
    const w = window as any;
    w.deferGPS = true;
    w.first = w.gps.locate().then(
      () => "success",
      (e: any) => e.code,
    );
    w.second = w.gps.locate().then(
      () => "success",
      (e: any) => e.code,
    );
  });
  expect(await page.evaluate(() => (window as any).second)).toBe("busy");
  await page
    .getByRole("button", { name: "Agree and continue", exact: true })
    .evaluate((button: HTMLButtonElement) => {
      button.click();
      button.click();
    });
  await expect
    .poll(() => page.evaluate(() => (window as any).gpsCalls))
    .toBe(1);
  expect(consents).toBe(1);
  await page.getByRole("button", { name: "Cancel location request" }).click();
  expect(await page.evaluate(() => (window as any).first)).toBe("cancelled");
  await page.evaluate(() => (window as any).finishGPS());
  await expect(page.getByTestId("gps-message")).toContainText("cancelled");
  await expect(page.getByTestId("gps-message")).not.toContainText("captured");
  await page.evaluate(() => {
    const w = window as any;
    w.deferGPS = false;
    w.third = w.gps.locate().then(
      (fix: any) => fix,
      (e: any) => e.code,
    );
  });
  await page
    .getByRole("button", { name: "Agree and continue", exact: true })
    .click();
  const fix = await page.evaluate(() => (window as any).third);
  expect(fix.accuracy_meters).toBe(5);
  expect(fix).not.toHaveProperty("mock_signal");
});
test("unmount settles pending consent and never starts GPS afterwards", async ({
  page,
}) => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/v1/me/location-consent", async (route) => {
    await blocked;
    await route.fulfill({ json: {} });
  });
  await mount(page);
  await gpsStub(page);
  await page.evaluate(() => {
    const w = window as any;
    w.pending = w.gps.locate().catch((e: any) => e.code);
  });
  const request = page.waitForRequest("**/api/v1/me/location-consent");
  await page
    .getByRole("button", { name: "Agree and continue", exact: true })
    .click();
  await request;
  await page.evaluate(() => (window as any).gpsRoot.unmount());
  expect(await page.evaluate(() => (window as any).pending)).toBe("cancelled");
  release();
  await expect
    .poll(() => page.evaluate(() => (window as any).gpsCalls))
    .toBe(0);
});
async function attendanceHarness(page: Page) {
  const traffic = { uploads: 0, punches: 0 };
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/attendance/status")) {
      await route.fulfill({
        json: {
          open: null,
          shift_date: "2026-12-28",
          branch: "Main",
          work_mode: "OFFICE",
          scheduled_start: "2026-12-28T09:00:00Z",
          scheduled_end: "2026-12-28T18:00:00Z",
          require_attendance_photo: true,
          office_fence: { lat: 11.3, lng: 77.7, radius_m: 100 },
        },
      });
    } else if (url.pathname.endsWith("/workforce/media")) {
      traffic.uploads++;
      await page.evaluate(() =>
        (window as any).events.push("upload-confirmed"),
      );
      await route.fulfill({ json: { id: "confirmed-photo" } });
    } else if (url.pathname.endsWith("/punch-in")) {
      traffic.punches++;
      expect(route.request().postDataJSON().selfie_media_id).toBe(
        "confirmed-photo",
      );
      await route.fulfill({ status: 201, json: {} });
    } else await route.fulfill({ json: { data: [] } });
  });
  await mount(page, true);
  await gpsStub(page);
  await page.evaluate(() => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      value: async () => {
        const canvas = document.createElement("canvas");
        canvas.width = 320;
        canvas.height = 320;
        const draw = () => {
          const ctx = canvas.getContext("2d")!;
          ctx.fillStyle = "#648";
          ctx.fillRect(0, 0, 320, 320);
        };
        draw();
        const stream = canvas.captureStream(10);
        const interval = setInterval(draw, 50);
        stream
          .getTracks()[0]
          .addEventListener("ended", () => clearInterval(interval));
        return stream;
      },
    });
  });
  return traffic;
}
async function selfie(page: Page) {
  await page
    .getByRole("button", { name: "Agree and open front camera", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Capture selfie", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Use this selfie", exact: true })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Location for work check-ins" }),
  ).toBeVisible();
}
test("upload precedes GPS and a GPS retry retains fresh confirmed evidence", async ({
  page,
}) => {
  const traffic = await attendanceHarness(page);
  await page.evaluate(() => {
    (window as any).gpsAccuracy = 95;
  });
  await page.getByRole("button", { name: "Punch in", exact: true }).click();
  await selfie(page);
  expect(traffic.uploads).toBe(1);
  expect(await page.evaluate(() => (window as any).gpsCalls)).toBe(0);
  await page
    .getByRole("button", { name: "Agree and continue", exact: true })
    .click();
  await expect(page.locator("#gps-harness [role=alert]")).toContainText(
    "±95 m",
  );
  expect(traffic.punches).toBe(0);
  await page.evaluate(() => {
    (window as any).gpsAccuracy = 5;
  });
  await page
    .getByRole("button", { name: "Retry GPS and punch in", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Agree and continue", exact: true })
    .click();
  await expect.poll(() => traffic.punches).toBe(1);
  expect(traffic.uploads).toBe(1);
  expect(await page.evaluate(() => (window as any).events)).toEqual([
    "upload-confirmed",
    "gps",
    "gps",
    "gps",
    "gps",
  ]);
});
test("selfie expiring during final GPS prompts recapture without submitting", async ({
  page,
}) => {
  const traffic = await attendanceHarness(page);
  await page.evaluate(() => {
    (window as any).deferGPS = true;
  });
  await page.getByRole("button", { name: "Punch in", exact: true }).click();
  await selfie(page);
  await page
    .getByRole("button", { name: "Agree and continue", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => (window as any).gpsCalls))
    .toBe(1);
  await page.evaluate(() => {
    const w = window as any;
    const actual = Date.now;
    Date.now = () => actual() + 181000;
    w.deferGPS = false;
    w.finishGPS();
  });
  await expect(page.locator("#gps-harness [role=alert]")).toContainText(
    "selfie expired",
  );
  await expect(
    page.getByRole("button", {
      name: "Recapture selfie and punch in",
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByTestId("gps-message")).toContainText("selfie expired");
  expect(traffic.punches).toBe(0);
  expect(traffic.uploads).toBe(1);
});

test("fix expiring before submission retries GPS without recapturing evidence", async ({
  page,
}) => {
  const traffic = await attendanceHarness(page);
  await page.evaluate(() => {
    (window as any).expireBeforeSubmit = true;
  });
  await page.getByRole("button", { name: "Punch in", exact: true }).click();
  await selfie(page);
  await page
    .getByRole("button", { name: "Agree and continue", exact: true })
    .click();
  await expect(page.locator("#gps-harness [role=alert]")).toContainText(
    "GPS fix expired",
  );
  expect(traffic.punches).toBe(0);
  await page
    .getByRole("button", { name: "Retry GPS and punch in", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Agree and continue", exact: true })
    .click();
  await expect.poll(() => traffic.punches).toBe(1);
  expect(traffic.uploads).toBe(1);
});

test("leaving the foreground cancels acquisition and ignores the late fix", async ({
  page,
}) => {
  await page.goto("/privacy");
  await gpsStub(page);
  const result = await page.evaluate(async () => {
    const w = window as any;
    w.deferGPS = true;
    const path = "/src/native/runtime.ts";
    const { freshPosition } = await import(/* @vite-ignore */ path);
    const pending = freshPosition().then(
      () => "success",
      (e: any) => e.code,
    );
    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
    const outcome = await pending;
    w.finishGPS();
    await Promise.resolve();
    await Promise.resolve();
    return { outcome, calls: w.gpsCalls };
  });
  expect(result).toEqual({ outcome: "cancelled", calls: 1 });
});
