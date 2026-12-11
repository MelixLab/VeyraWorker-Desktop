import { useCallback, useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { useTranslation } from "react-i18next";
import { mobileReply, type Status, type Action } from "./mobileControlState";
import "./MobileControlSection.css";
import { Button } from "../ui/Button";
import { FieldRow, Section } from "../ui/Section";



export function MobileControlSection() {
  const { t, i18n } = useTranslation("settings");
  const [{ status, error }, setSnapshot] = useState<{ status?: Status; error: string }>({ error: "" });
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now);
  const sequence = useRef(0);
  const mutating = useRef(false);
  const reading = useRef(false);

  const request = useCallback(async (action: Action, fingerprint?: string) => {
    if (mutating.current || (action === "status" && reading.current)) return;
    const id = ++sequence.current;
    if (action === "status") reading.current = true;
    else {
      mutating.current = true;
      setBusy(true);
    }
    try {
      const result = await window.veyra.request(`/mobile-control/${action}`, action === "status" ? undefined : {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(fingerprint === undefined ? {} : { fingerprint }),
      });
      if (id !== sequence.current) return;
      setSnapshot(previous => mobileReply(result, action, previous.status));
      setNow(Date.now());
    } catch {
      if (id === sequence.current) {
        setSnapshot({ error: "mobile.unavailable" });
      }
    } finally {
      if (action === "status") reading.current = false;
      else { mutating.current = false; setBusy(false); }
    }
  }, []);

  useEffect(() => {
    void request("status");
    const timer = window.setInterval(() => void request("status"), 4000);
    return () => { window.clearInterval(timer); ++sequence.current; reading.current = false; };
  }, [request]);

  useEffect(() => {
    if (!status?.enabled || !status.qrPayload) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [status?.enabled, status?.qrPayload]);

  const expires = typeof status?.expiresAt === "number" ? status.expiresAt : Date.parse(status?.expiresAt ?? "");
  const live = Boolean(status?.qrPayload && (status.expiresAt == null || expires > now));
  return <div className="mc-settings__inner">
    <Section title={t("sections.mobileControl")} description={t("mobile.description")}>
      {error && <p className="mc-mobile__alert" role="alert">{t(error)}</p>}
      <FieldRow label={t("mobile.local")} hint={status?.enabled ? status.origin : undefined}>
        {status ? <><span className="mc-mobile__status" role="status">{t(status.enabled ? "mobile.on" : "mobile.off")}</span><Button size="sm" disabled={busy}
          onClick={() => void request(status.enabled ? "disable" : "enable")}>
          {t(status.enabled ? "mobile.disable" : "mobile.enable")}</Button></> :
          <Button size="sm" onClick={() => void request("status")}>{t("mobile.reload")}</Button>}
      </FieldRow>
    </Section>
    {status?.enabled && <>
      <Section title={t("mobile.pair")} description={t("mobile.scan")} action={
        <Button size="sm" disabled={busy} onClick={() => void request("issue")}>{t("mobile.issue")}</Button>
      }>
        {(live || Number.isFinite(expires)) && <div className="mc-mobile__pairing">
          {live && <QRCodeSVG value={status.qrPayload!} size={240} marginSize={4} title={t("mobile.pair")} />}
        {Number.isFinite(expires) && <p>{expires > now ? t("mobile.expiry", { time: new Date(expires).toLocaleTimeString(i18n.language) }) : t("mobile.expired")}</p>}
        </div>}
      </Section>
      <Section title={t("mobile.devices")} description={t("mobile.compare")}>
        {!status.devices.length && <p className="mc-mobile__empty">{t("mobile.empty")}</p>}
        {status.devices.map(({ fingerprint, approved }) => <div key={fingerprint} className="mc-mobile__device">
          <code dir="ltr">{fingerprint}</code>
          <span className="mc-mobile__status">{t(approved ? "mobile.approved" : "mobile.pending")}</span>
          <div className="mc-mobile__actions">
            {!approved && <Button size="sm" disabled={busy} onClick={() => void request("confirm", fingerprint)}>{t("mobile.match")}</Button>}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void request("revoke", fingerprint)}>{t("mobile.revoke")}</Button>
          </div>
        </div>)}
      </Section>
    </>}
  </div>;
}
