import { Fragment } from "react";
import { Card, CloseButton, ProgressBar, Separator, Spinner, Tooltip } from "@heroui/react";
import {
  formatBytes,
  formatEta,
  formatSpeed,
  phaseLabel,
} from "../../../extension/lib/format.js";
import { ERROR_CODES, ERROR_MESSAGES } from "../../../extension/lib/errors.js";
import { isActiveRecord } from "../hooks/usePopupController.js";
import { AlertCircleIcon, CheckCircleIcon } from "./Icons.jsx";

function errorText(error) {
  if (error && typeof error === "object" && typeof error.message === "string" && error.message.trim()) {
    return error.message.trim();
  }
  return ERROR_MESSAGES[ERROR_CODES.DOWNLOAD_FAILED];
}

function DownloadRow({ record, onDismiss }) {
  const active = isActiveRecord(record);
  const percent =
    typeof record.percent === "number" && Number.isFinite(record.percent)
      ? Math.min(100, Math.max(0, Math.round(record.percent)))
      : null;

  const activeStatus = (() => {
    if (!active) return "";
    const parts = [
      record.state === "starting"
        ? "Starting download..."
        : phaseLabel(record.phase, record.phaseStatus),
    ];
    if (percent !== null) parts.push(`${percent}%`);
    const speed = formatSpeed(record.speed);
    if (speed) parts.push(speed);
    const eta = formatEta(record.eta);
    if (eta) parts.push(`ETA ${eta}`);
    return parts.join(" · ");
  })();

  const doneSize = record.state === "done" ? formatBytes(record.fileSize) : null;
  const doneStatus = doneSize ? `Done · ${doneSize}` : "Done";
  const displayPath = record.displayPath || record.filePath || record.fileName || "";
  const savedLine = displayPath ? `Saved to ${displayPath}` : "Saved";

  return (
    <li
      data-testid="download-item"
      data-state={record.state}
      data-download-id={record.id}
      aria-busy={active ? "true" : "false"}
      className="flex flex-col gap-1.5 px-3.5 py-2.5"
    >
      <div className="flex items-start gap-2">
        <span className="mt-[2px] flex shrink-0 items-center" aria-hidden="true">
          {active && <Spinner size="sm" color="accent" className="size-3.5" />}
          {record.state === "done" && <CheckCircleIcon className="size-3.5 text-success" />}
          {record.state === "error" && <AlertCircleIcon className="size-3.5 text-danger" />}
        </span>

        <p
          data-testid="download-title"
          className="m-0 min-w-0 flex-1 line-clamp-2 text-[12.5px] font-semibold leading-[17px] text-foreground [overflow-wrap:anywhere]"
        >
          {record.title || record.url || "Download"}
        </p>

        {!active && (
          <Tooltip delay={450}>
            <CloseButton
              data-testid="download-dismiss"
              aria-label="Dismiss download"
              onPress={() => onDismiss(record.id)}
              className="-mr-1 -mt-0.5 size-6 rounded-full bg-transparent text-muted hover:bg-default hover:text-foreground"
            />
            <Tooltip.Content placement="top" showArrow className="text-[11px]">
              <Tooltip.Arrow />
              Dismiss
            </Tooltip.Content>
          </Tooltip>
        )}
      </div>

      {active && (
        <>
          <ProgressBar
            data-testid="download-progress"
            aria-label="Download progress"
            color="accent"
            size="sm"
            minValue={0}
            maxValue={100}
            value={percent !== null ? percent : undefined}
            isIndeterminate={percent === null}
            valueLabel={percent !== null ? `${percent}%` : "Starting download"}
            className="mt-0.5 gap-0"
          >
            <ProgressBar.Track className="h-1.5 rounded-full bg-surface-tertiary">
              <ProgressBar.Fill className="rounded-full" />
            </ProgressBar.Track>
          </ProgressBar>

          <p
            data-testid="download-status"
            className="m-0 text-[11.5px] leading-[16px] text-muted tabular-nums [overflow-wrap:anywhere]"
          >
            {activeStatus}
          </p>
        </>
      )}

      {record.state === "done" && (
        <>
          <p
            data-testid="download-status"
            className="m-0 text-[11.5px] font-medium leading-[16px] text-success-soft-foreground tabular-nums"
          >
            {doneStatus}
          </p>
          <p
            data-testid="download-path"
            className="m-0 font-mono text-[11px] leading-[15px] text-muted [overflow-wrap:anywhere]"
          >
            {savedLine}
          </p>
        </>
      )}

      {record.state === "error" && (
        <p
          data-testid="download-error"
          className="m-0 text-[11.5px] leading-[16px] text-danger-soft-foreground [overflow-wrap:anywhere]"
        >
          {errorText(record.error)}
        </p>
      )}
    </li>
  );
}

export function DownloadsSection({ downloads, onDismiss }) {
  const active = downloads.filter(isActiveRecord);
  const inactive = downloads.filter((record) => !isActiveRecord(record));
  const shown = [...active, ...inactive.slice(0, 2)];

  if (shown.length === 0) return null;

  return (
    <section
      data-testid="activity"
      aria-live="polite"
      className="flex flex-col gap-1.5"
    >
      <div className="flex items-baseline justify-between gap-2 px-1">
        <h2 className="m-0 text-[11.5px] font-semibold tracking-[0.02em] text-muted">
          Downloads
        </h2>
        {active.length > 0 && (
          <p
            data-testid="activity-note"
            className="m-0 whitespace-nowrap text-[11px] font-medium text-accent-soft-foreground"
          >
            Continues if popup closes
          </p>
        )}
      </div>

      <Card variant="default" className="gap-0 overflow-hidden rounded-[14px] p-0">
        <ul className="m-0 flex list-none flex-col p-0" data-role="download-list">
          {shown.map((record, index) => (
            <Fragment key={record.id}>
              {index > 0 && <Separator className="bg-separator" />}
              <DownloadRow record={record} onDismiss={onDismiss} />
            </Fragment>
          ))}
        </ul>
      </Card>
    </section>
  );
}
