import {
  freshPosition,
  installationId,
  platform,
  checkPosition,
  checkFence,
  LocationError,
  locationCancelled,
  type LocateOptions,
  type WorkLocation,
} from "../native/runtime";
import { useEffect, useRef, useState } from "react";
import { post } from "../features/client";
type Acquisition = {
  resolve: (value: WorkLocation) => void;
  reject: (error: Error) => void;
  controller: AbortController;
  options: LocateOptions;
  started: boolean;
  detach: () => void;
};
export function useLocation() {
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(
    "Location requested only for work actions",
  );
  const pending = useRef<Acquisition | null>(null);
  const mounted = useRef(true);
  function finish(request: Acquisition, error?: Error, value?: WorkLocation) {
    if (pending.current !== request) return;
    pending.current = null;
    request.detach();
    if (error) request.controller.abort();
    if (mounted.current) {
      setVisible(false);
      setBusy(false);
      setMessage(error ? error.message : "GPS fix captured for this action");
    }
    if (error) request.reject(error);
    else request.resolve(value!);
  }
  function cancel() {
    if (pending.current) finish(pending.current, locationCancelled());
  }
  useEffect(() => {
    mounted.current = true;
    const hide = () => {
      if (document.hidden) cancel();
    };
    document.addEventListener("visibilitychange", hide);
    return () => {
      mounted.current = false;
      document.removeEventListener("visibilitychange", hide);
      cancel();
    };
  }, []);
  function locate(options: LocateOptions = {}): Promise<WorkLocation> {
    if (!mounted.current || options.signal?.aborted || document.hidden) {
      const error = locationCancelled();
      if (mounted.current) setMessage(error.message);
      return Promise.reject(error);
    }
    if (pending.current) {
      const error = new LocationError(
        "busy",
        "A location request is already in progress. Finish or cancel it before retrying.",
      );
      setMessage(error.message);
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      const request: Acquisition = {
        resolve,
        reject,
        controller: new AbortController(),
        options,
        started: false,
        detach: () => {},
      };
      const abort = () => finish(request, locationCancelled());
      options.signal?.addEventListener("abort", abort, { once: true });
      request.detach = () =>
        options.signal?.removeEventListener("abort", abort);
      pending.current = request;
      setMessage("Waiting for foreground location consent");
      setVisible(true);
    });
  }
  async function agree() {
    const request = pending.current;
    if (!request || request.started) return;
    request.started = true; // Synchronous guard also covers rapid duplicate clicks.
    setBusy(true);
    setMessage("Recording location consent…");
    try {
      await post("/me/location-consent", {
        granted: true,
        policy_version: "foreground-2026-11",
      });
      if (pending.current !== request) return;
      const installation = await installationId();
      if (pending.current !== request) return;
      setMessage("Getting a fresh GPS fix (up to three attempts)…");
      const position = await freshPosition(request.controller.signal);
      if (pending.current !== request) return;
      checkPosition(position);
      checkFence(position, request.options.fence);
      finish(request, undefined, {
        client_event_id: crypto.randomUUID(),
        lat: position.coords.latitude,
        lng: position.coords.longitude,
        accuracy_meters: position.coords.accuracy,
        captured_at: new Date(position.timestamp).toISOString(),
        installation_id: installation,
        platform,
      });
    } catch (error) {
      finish(
        request,
        error instanceof Error
          ? error
          : new Error("Location failed. Retry GPS."),
      );
    }
  }
  const modal = visible ? (
    <div className="modal-scrim">
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="location-title"
        className="disclosure"
      >
        <h2 id="location-title">Location for work check-ins</h2>
        <p>
          Telite CRM collects your foreground location when you punch
          attendance, arrive at or complete a customer job, or record a sales
          visit. Your company administrator can view these work locations and
          timestamps.
        </p>
        <p>
          No background location is collected. You can decline; other screens
          remain available. Contact your administrator for a reviewed attendance
          or service exception.
        </p>
        {busy && <p role="status">{message}</p>}
        <button disabled={busy} onClick={() => void agree()}>
          Agree and continue
        </button>
        <button
          className="secondary"
          onClick={() => {
            if (pending.current)
              finish(
                pending.current,
                busy
                  ? locationCancelled()
                  : new LocationError(
                      "cancelled",
                      "Location declined. Other features remain available.",
                    ),
              );
          }}
        >
          {busy ? "Cancel location request" : "Not now"}
        </button>
      </section>
    </div>
  ) : null;
  return {
    locate,
    cancel,
    modal,
    message,
    reportError: (message: string) => {
      if (mounted.current) setMessage(message);
    },
  };
}
