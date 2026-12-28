"use client";
import { useId } from "react";
import styles from "./autoJoinCheckbox.module.css";

const timeFormat = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  timeZoneName: "shortOffset",
});

export function AutoJoinCheckbox({
  checked,
  onChange,
  scheduledAt,
  disabled,
  needsLink,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  scheduledAt: string;
  disabled?: boolean;
  needsLink?: boolean;
}) {
  const id = useId();
  const time = new Date(scheduledAt);
  const formatted = checked && Number.isFinite(time.getTime()) ? timeFormat.format(time) : null;

  return (
    <div className={`${styles.root}${disabled ? ` ${styles.rootDisabled}` : ""}`}>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        data-needs-link={checked && needsLink ? "true" : undefined}
        disabled={disabled}
        className={styles.switch}
        onClick={() => onChange(!checked)}
      >
        <span className={styles.thumb} aria-hidden="true" />
      </button>
      <label htmlFor={id} className={styles.labelGroup}>
        <span className={styles.label}>Let TINA join automatically</span>
        {formatted && <span className={styles.meta}>at {formatted}</span>}
        {checked && needsLink ? (
          <span className={styles.needsLinkBadge}>Needs a link</span>
        ) : !formatted && needsLink ? (
          <span className={styles.hint}>Needs a link</span>
        ) : null}
      </label>
    </div>
  );
}
