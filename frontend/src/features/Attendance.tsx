import { useEffect, useRef, useState } from "react";
import { ApiError } from "../api";
import {
  checkPosition,
  checkFence,
  positionOf,
  locationCancelled,
  LocationError,
  type LocateOptions,
  type WorkLocation,
} from "../native/runtime";
import { useSelfie, type Photo } from "../enterprise/Evidence";
import {
  uploadEvidence,
  EvidenceDisclosure,
  useEnterprise,
  dateTime,
  number,
} from "../enterprise/shared";
import { Field } from "../components/Field";
import { get, post, form } from "./client";
export function Attendance({
  profile,
  run,
  locate,
  onLocationError,
}: {
  profile: any;
  run: (fn: () => Promise<void>) => Promise<void>;
  locate: (options?: LocateOptions) => Promise<WorkLocation>;
  onLocationError?: (message: string) => void;
}) {
  const selfie = useSelfie();
  const { config } = useEnterprise();
  const [includePhoto, setIncludePhoto] = useState(false),
    [offset, setOffset] = useState(0);
  const [status, setStatus] = useState<any>(null),
    [rows, setRows] = useState<any[]>([]),
    [leaves, setLeaves] = useState<any[]>([]);
  const load = async () => {
    const [s, a, l] = await Promise.all([
      get("/attendance/status"),
      get(`/attendance?limit=25&offset=${offset}`),
      get("/leave-requests"),
    ]);
    setStatus(s);
    setRows(a.data);
    setLeaves(l.data);
  };
  useEffect(() => {
    void run(load);
  }, [offset]);
  const draft = useRef<{
    key: string;
    photo?: Photo;
    mediaId?: string;
    location?: WorkLocation;
  } | null>(null);
  const punching = useRef<AbortController | null>(null);
  const [retryStep, setRetryStep] = useState<"selfie" | "gps" | null>(null);
  useEffect(
    () => () => {
      punching.current?.abort();
      draft.current = null;
    },
    [],
  );
  async function punch() {
    if (punching.current) return;
    const controller = new AbortController();
    punching.current = controller;
    const active = () => {
      if (controller.signal.aborted) throw locationCancelled();
    };
    try {
      const current = await get("/attendance/status");
      active();
      setStatus(current);
      const key = `${profile.tenant.id}:${profile.user.id}:${current.open?.id || "in:" + current.shift_date}`;
      if (draft.current?.key !== key) draft.current = { key };
      const evidence = draft.current;
      const photoRequired = current.require_attendance_photo || includePhoto;
      const checkPhoto = () => {
        if (
          photoRequired &&
          (!evidence.photo ||
            !Number.isFinite(Date.parse(evidence.photo.captured_at)) ||
            Math.abs(Date.now() - Date.parse(evidence.photo.captured_at)) >
              180000)
        ) {
          evidence.photo = undefined;
          evidence.mediaId = undefined;
          evidence.location = undefined;
          setRetryStep("selfie");
          throw Error(
            "The selfie expired (180-second limit). Recapture the selfie; attendance has not been submitted.",
          );
        }
      };
      if (photoRequired) {
        if (!evidence.photo) {
          evidence.photo = await selfie.capture();
          active();
          evidence.location = undefined;
        }
        checkPhoto();
        if (!evidence.mediaId) {
          evidence.mediaId = await uploadEvidence(
            current.open ? "ATTENDANCE_OUT" : "ATTENDANCE_IN",
            evidence.photo!.image,
            evidence.photo!.captured_at,
          );
          active();
        }
        checkPhoto();
      } else {
        evidence.photo = undefined;
        evidence.mediaId = undefined;
      }
      // An explicit retry keeps uploaded evidence but acquires a final fresh fix.
      evidence.location = undefined;
      setRetryStep("gps");
      evidence.location = await locate({
        signal: controller.signal,
        fence: current.office_fence,
      });
      active();
      checkPhoto();
      checkPosition(positionOf(evidence.location));
      checkFence(positionOf(evidence.location), current.office_fence);
      const body = {
        location: evidence.location,
        selfie_media_id: evidence.mediaId || null,
      };
      if (current.open)
        await post(
          `/attendance/${current.open.id}/punch-out`,
          body,
          current.open.version,
        );
      else
        await post("/attendance/punch-in", {
          ...body,
          work_mode: current.work_mode,
        });
      active();
      draft.current = null;
      setRetryStep(null);
      await load();
    } catch (error) {
      active();
      if (error instanceof ApiError && error.code === "FRESH_SELFIE_REQUIRED") {
        if (draft.current) {
          draft.current.photo = undefined;
          draft.current.mediaId = undefined;
        }
        setRetryStep("selfie");
        error = Error(
          "The server requires a fresh selfie. Check automatic device time and recapture the selfie; attendance was not submitted.",
        );
      }
      if (
        error instanceof ApiError &&
        error.code === "FRESH_ACCURATE_LOCATION_REQUIRED"
      ) {
        error = new LocationError(
          "stale_fix",
          "The server rejected the GPS freshness. Check automatic device time and retry GPS; your uploaded selfie is kept while fresh.",
        );
        setRetryStep("gps");
      }
      if (error instanceof ApiError && error.code === "OUTSIDE_GEOFENCE") {
        // A changed office pin can make the last status stale. Re-read the
        // authoritative fence for feedback, never override the server rejection.
        const fix = draft.current?.location;
        try {
          const latest = await get("/attendance/status");
          active();
          setStatus(latest);
          if (fix) checkFence(positionOf(fix), latest.office_fence);
        } catch (fenceError) {
          active();
          if (fenceError instanceof LocationError) error = fenceError;
        }
        if (error instanceof ApiError)
          error = new LocationError(
            "outside_fence",
            "The server rejected the office fence. Refresh attendance and ask your administrator to review the pin before retrying GPS.",
          );
        setRetryStep("gps");
      }
      if (error instanceof LocationError && error.code === "cancelled")
        setRetryStep(null);
      if (error instanceof Error) onLocationError?.(error.message);
      throw error;
    } finally {
      if (punching.current === controller) punching.current = null;
    }
  }
  return (
    <>
      <section className="panel form-panel">
        <h2>Attendance</h2>
        <p>
          {status?.branch} · {status?.work_mode}
        </p>
        <p>
          Shift:{" "}
          {status
            ? new Date(status.scheduled_start).toLocaleTimeString(undefined, {
                timeZone: config?.timezone,
              })
            : "Loading…"}{" "}
          –{" "}
          {status
            ? new Date(status.scheduled_end).toLocaleTimeString(undefined, {
                timeZone: config?.timezone,
              })
            : ""}
        </p>
        <strong>
          {status?.open ? "Shift in progress" : "Ready for your shift"}
        </strong>
        <p className="hint">
          {status?.require_attendance_photo
            ? "A fresh front-camera selfie is required for both punch-in and punch-out."
            : "Attendance photo is optional for your account."}
        </p>
        {!status?.require_attendance_photo && (
          <label className="check">
            <input
              type="checkbox"
              checked={includePhoto}
              onChange={(e) => setIncludePhoto(e.target.checked)}
            />
            Include an attendance selfie
          </label>
        )}
        <div className="actions">
          <button disabled={!status} onClick={() => void run(punch)}>
            {retryStep === "selfie"
              ? "Recapture selfie and "
              : retryStep === "gps"
                ? "Retry GPS and "
                : ""}
            {retryStep
              ? status?.open
                ? "punch out"
                : "punch in"
              : status?.open
                ? "Punch out"
                : "Punch in"}
          </button>
        </div>
      </section>
      <section className="panel form-panel">
        <div className="section-heading">
          <h2>Recent attendance</h2>
          <button className="secondary" onClick={() => void run(load)}>
            Refresh attendance
          </button>
        </div>
        {rows.map((r) => (
          <article className="work-card" key={r.id}>
            <b>
              {r.display_name} · {r.shift_date}
            </b>
            <p>
              {r.status} ·{" "}
              {r.late_minutes > 0 ? `LATE (${r.late_minutes} min)` : "On time"}{" "}
              · {r.work_mode}
            </p>
            <p>
              {dateTime(r.punch_in, config?.timezone)} –{" "}
              {dateTime(r.punch_out, config?.timezone)}
            </p>
            <p>
              Worked: {number(r.worked_hours)} h · Early exit:{" "}
              {number(r.early_exit_minutes)} min · Calculated extra:{" "}
              {number(r.calculated_overtime_minutes)} min · Approved OD:{" "}
              {number(r.approved_overtime_minutes)} min
            </p>
            {r.selfie_media_id && (
              <EvidenceDisclosure
                id={r.selfie_media_id}
                label="Punch-in selfie"
              />
            )}
            {r.out_selfie_media_id && (
              <EvidenceDisclosure
                id={r.out_selfie_media_id}
                label="Punch-out selfie"
              />
            )}
          </article>
        ))}
        <div className="pagination">
          <button
            className="secondary"
            disabled={!offset}
            onClick={() => setOffset(Math.max(0, offset - 25))}
          >
            Previous attendance
          </button>
          <span>Page {offset / 25 + 1}</span>
          <button
            className="secondary"
            disabled={rows.length < 25}
            onClick={() => setOffset(offset + 25)}
          >
            Next attendance
          </button>
        </div>
        {!rows.length && <p>No attendance recorded.</p>}
      </section>
      <form
        className="panel form-panel"
        onSubmit={(e) => {
          const f = form(e);
          void run(async () => {
            await post("/leave-requests", {
              ...f,
              starts_at: new Date(String(f.starts_at)).toISOString(),
              ends_at: new Date(String(f.ends_at)).toISOString(),
            });
            await load();
          });
        }}
      >
        <h2>Leave & permission request</h2>
        <Field label="From" name="starts_at" type="datetime-local" required />
        <Field label="Until" name="ends_at" type="datetime-local" required />
        <label className="field">
          Request type
          <select name="kind">
            {["ANNUAL", "SICK", "HALF_DAY", "PERMISSION", "ON_DUTY"].map(
              (v) => (
                <option key={v}>{v}</option>
              ),
            )}
          </select>
        </label>
        <Field label="Reason" name="reason" minLength={5} required />
        <button>Submit request</button>
      </form>
      <section className="panel form-panel">
        <h2>Leave requests</h2>
        {leaves.map((l) => (
          <article className="work-card" key={l.id}>
            <b>
              {l.display_name} · {l.kind}
            </b>
            <p>
              {l.reason} · {l.status}
            </p>
            <p>
              {new Date(l.starts_at).toLocaleString()} –{" "}
              {new Date(l.ends_at).toLocaleString()}
            </p>
            {l.status === "PENDING" && l.user_id !== profile.user.id && (
              <p className="hint">
                Authorized supervisors can review this request in Team
                Approvals.
              </p>
            )}
          </article>
        ))}
      </section>
      {selfie.modal}
    </>
  );
}
