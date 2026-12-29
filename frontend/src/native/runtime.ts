import { Capacitor, registerPlugin } from "@capacitor/core";
import { Preferences } from "@capacitor/preferences";
import { App } from "@capacitor/app";
import packageInfo from "../../package.json";
export const native = Capacitor.isNativePlatform();
export const platform = native ? "android" : "web";
export const apiOrigin = native ? import.meta.env.VITE_API_ORIGIN || "" : "";
if (
  native &&
  (!/^https:\/\/[^/]+$/.test(apiOrigin) ||
    new URL(apiOrigin).origin !== apiOrigin ||
    new URL(apiOrigin).username ||
    new URL(apiOrigin).password)
)
  throw Error(
    "Build Android with VITE_API_ORIGIN set to your HTTPS CRM origin, without a path.",
  );
export const endpoint = (path: string) => apiOrigin + path;
export async function installationId(): Promise<string> {
  const key = "telite-installation";
  let value = native
    ? (await Preferences.get({ key })).value
    : sessionStorage.getItem(key);
  if (!value) {
    value = crypto.randomUUID();
    if (native) await Preferences.set({ key, value });
    else sessionStorage.setItem(key, value);
  }
  return value;
}
export async function appVersion() {
  return native ? (await App.getInfo()).version : packageInfo.version;
}
export const FrontCamera = registerPlugin<{
  capture(): Promise<{ image: string }>;
  configuration(): Promise<{ pushConfigured: boolean }>;
}>("FrontCamera");
export type LocationErrorCode =
  | "permission_denied"
  | "timeout"
  | "stale_fix"
  | "low_accuracy"
  | "outside_fence"
  | "unavailable"
  | "cancelled"
  | "busy";
export class LocationError extends Error {
  constructor(
    public readonly code: LocationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "LocationError";
  }
}
export type WorkPosition = {
  timestamp: number;
  coords: { latitude: number; longitude: number; accuracy: number };
};
export type OfficeFence = { lat: number; lng: number; radius_m: number };
export type WorkLocation = {
  client_event_id: string;
  lat: number;
  lng: number;
  accuracy_meters: number;
  captured_at: string;
  installation_id: string;
  platform: "android" | "web";
};
export type LocateOptions = {
  signal?: AbortSignal;
  fence?: OfficeFence | null;
};
export const locationCancelled = () =>
  new LocationError(
    "cancelled",
    "Location cancelled. Retry when this screen is open; attendance was not submitted.",
  );
export function locationError(error: unknown): LocationError {
  if (error instanceof LocationError) return error;
  const code = (error as { code?: number | string })?.code;
  if (code === 1 || code === "OS-PLUG-GLOC-0003")
    return new LocationError(
      "permission_denied",
      "Location permission denied. Enable precise location in device settings and retry GPS.",
    );
  if (code === 3 || code === "OS-PLUG-GLOC-0010")
    return new LocationError(
      "timeout",
      "GPS timed out. Move near a window or outdoors and retry GPS.",
    );
  return new LocationError(
    "unavailable",
    "Location is unavailable. Check device location services and retry GPS.",
  );
}
export function checkPosition(position: WorkPosition, maxAge = 60000) {
  if (
    !Number.isFinite(position.timestamp) ||
    Math.abs(Date.now() - position.timestamp) > maxAge
  )
    throw new LocationError(
      "stale_fix",
      "GPS fix expired. Retry GPS with automatic device time enabled (a fix within 60 seconds is required).",
    );
  const { latitude, longitude, accuracy } = position.coords;
  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    Math.abs(latitude) > 90 ||
    Math.abs(longitude) > 180 ||
    !Number.isFinite(accuracy) ||
    accuracy < 0
  )
    throw new LocationError(
      "unavailable",
      "GPS returned invalid coordinates. Retry GPS.",
    );
  if (accuracy > 50)
    throw new LocationError(
      "low_accuracy",
      `GPS accuracy is ±${Math.ceil(accuracy)} m; required: ±50 m or better. Move near a window or outdoors and retry GPS.`,
    );
}
export function checkFence(position: WorkPosition, fence?: OfficeFence | null) {
  if (!fence) return;
  const radians = (n: number) => (n * Math.PI) / 180;
  const a = radians(position.coords.latitude),
    b = radians(fence.lat);
  const h =
    Math.sin((b - a) / 2) ** 2 +
    Math.cos(a) *
      Math.cos(b) *
      Math.sin(radians(fence.lng - position.coords.longitude) / 2) ** 2;
  const distance =
    6371000 * 2 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
  if (distance + position.coords.accuracy > fence.radius_m)
    throw new LocationError(
      "outside_fence",
      `Outside office fence: distance ${distance.toFixed(1)} m + accuracy ±${position.coords.accuracy.toFixed(1)} m exceeds the ${fence.radius_m} m radius. Move inside and retry GPS, or ask your administrator to review the office pin.`,
    );
}
export function positionOf(fix: WorkLocation): WorkPosition {
  return {
    timestamp: Date.parse(fix.captured_at),
    coords: {
      latitude: fix.lat,
      longitude: fix.lng,
      accuracy: fix.accuracy_meters,
    },
  };
}
function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(locationCancelled());
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    work
      .then(resolve, reject)
      .finally(() => signal?.removeEventListener("abort", abort));
  });
}
// getCurrentPosition has no cancellation API. Keep its slot until it settles,
// discard cancelled results, and never launch a competing native acquisition.
let acquiringPosition = false;
export function freshPosition(
  externalSignal?: AbortSignal,
): Promise<WorkPosition> {
  if (externalSignal?.aborted || document.hidden)
    return Promise.reject(locationCancelled());
  if (acquiringPosition)
    return Promise.reject(
      new LocationError(
        "busy",
        "A GPS request is already finishing. Wait a moment, then retry GPS.",
      ),
    );
  acquiringPosition = true;
  const controller = new AbortController();
  const signal = controller.signal;
  const abort = () => controller.abort();
  const hide = () => {
    if (document.hidden) abort();
  };
  externalSignal?.addEventListener("abort", abort, { once: true });
  document.addEventListener("visibilitychange", hide);
  const work = (async () => {
    const active = () => {
      if (signal?.aborted || document.hidden) throw locationCancelled();
    };
    const options = { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 };
    let acquire: () => Promise<WorkPosition>;
    if (native && Capacitor.isPluginAvailable("Geolocation")) {
      const { Geolocation } = await import("@capacitor/geolocation");
      active();
      let permission = await Geolocation.checkPermissions();
      active();
      if (permission.location !== "granted")
        permission = await Geolocation.requestPermissions({
          permissions: ["location"],
        });
      active();
      if (permission.location !== "granted") throw locationError({ code: 1 });
      acquire = () => Geolocation.getCurrentPosition(options);
    } else {
      if (!navigator.geolocation) throw locationError(null);
      acquire = () =>
        new Promise<GeolocationPosition>((resolve, reject) =>
          navigator.geolocation.getCurrentPosition(resolve, reject, options),
        );
    }
    let lastError = locationError(null);
    for (let attempt = 0; attempt < 3; attempt++) {
      active();
      try {
        const position = await acquire();
        active();
        // Acquire with five seconds of headroom; submission/server still enforce 60 s.
        checkPosition(position, 55000);
        return position; // First fresh <=50 m fix; no needless extra GPS work.
      } catch (error) {
        lastError = locationError(error);
        if (!["low_accuracy", "stale_fix", "timeout"].includes(lastError.code))
          throw lastError;
      }
    }
    throw lastError;
  })()
    .catch((error) => {
      throw locationError(error);
    })
    .finally(() => {
      acquiringPosition = false;
      externalSignal?.removeEventListener("abort", abort);
      document.removeEventListener("visibilitychange", hide);
    });
  return abortable(work, signal);
}
export async function saveFile(blob: Blob, filename: string) {
  if (native) {
    const { Filesystem, Directory } = await import("@capacitor/filesystem");
    const { Share } = await import("@capacitor/share");
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(Error("Could not prepare export."));
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.readAsDataURL(blob);
    });
    const name =
      crypto.randomUUID() + "-" + filename.replace(/[^a-zA-Z0-9._-]/g, "_");
    const file = await Filesystem.writeFile({
      directory: Directory.Cache,
      path: name,
      data,
    });
    try {
      await Share.share({ title: "Telite CRM export", files: [file.uri] });
    } finally {
      // Share targets may finish reading after the chooser returns.
      setTimeout(() => {
        void Filesystem.deleteFile({
          directory: Directory.Cache,
          path: name,
        }).catch(() => {});
      }, 300000);
    }
    return;
  }
  const url = URL.createObjectURL(blob),
    link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export async function clearInstallation() {
  sessionStorage.removeItem("telite-installation");
  if (native) await Preferences.remove({ key: "telite-installation" });
}
