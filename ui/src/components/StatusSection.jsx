import { Alert, Button, Card, Chip, Spinner } from "@heroui/react";
import { formatDuration } from "../../../extension/lib/format.js";
import { CONTEXT_LINK } from "../hooks/usePopupController.js";
import { DownloadIcon, GlobeIcon, LinkIcon, NoVideoIcon, RetryIcon } from "./Icons.jsx";
import { VideoThumbnail } from "./VideoThumbnail.jsx";

function ContextChip({ context }) {
  const isLink = context === CONTEXT_LINK;
  return (
    <Chip
      size="sm"
      variant="soft"
      color={isLink ? "accent" : "default"}
      data-testid="probe-context"
      className="h-[22px] shrink-0 gap-1 px-2 text-[11px] font-medium"
    >
      {isLink ? <LinkIcon className="size-3 shrink-0" /> : <GlobeIcon className="size-3 shrink-0" />}
      <Chip.Label>{context}</Chip.Label>
    </Chip>
  );
}

function buildVideoMeta(video) {
  if (!video) return "";
  const parts = [];
  if (video.site) parts.push(video.site);
  if (video.uploader) parts.push(video.uploader);
  if (video.isLive) {
    parts.push("Live");
  } else {
    const duration = formatDuration(video.duration);
    if (duration) parts.push(duration);
  }
  return parts.join(" · ");
}

export function StatusSection({
  card,
  actionError,
  downloadDisabled,
  downloadLabel,
  onDownload,
  onRetry,
  onPageInstead,
}) {
  if (card.state === "error") {
    return (
      <Alert
        status="danger"
        data-testid="status-card"
        data-state="error"
        aria-busy="false"
        className="helper-alert gap-3 rounded-[14px] px-3.5 py-3"
      >
        <Alert.Indicator className="mt-0.5 shrink-0 p-0.5" />
        <Alert.Content className="min-w-0 gap-2.5">
          <div className="status-live w-full" role="status" aria-live="polite">
            <div className="flex items-start justify-between gap-2">
              <Alert.Title
                as="h2"
                data-testid="status-heading"
                className="m-0 min-w-0 flex-1 text-[13px] font-semibold leading-[18px] tracking-[-0.01em] text-danger-soft-foreground"
              >
                {card.heading}
              </Alert.Title>
              <ContextChip context={card.context} />
            </div>
            {card.detail ? (
              <Alert.Description
                as="p"
                data-role="status-detail"
                className="m-0 text-[12px] leading-[17px] text-foreground/80 [overflow-wrap:anywhere]"
              >
                {card.detail}
              </Alert.Description>
            ) : null}
          </div>

          {(card.retry || card.pageInstead) && (
            <div className="flex flex-wrap items-center gap-2" data-role="status-actions">
              {card.retry && (
                <Button
                  type="button"
                  variant="danger-soft"
                  size="sm"
                  data-testid="retry-button"
                  onPress={onRetry}
                  className="h-8 rounded-full px-3 text-[12px] font-semibold"
                >
                  <RetryIcon className="size-3.5" />
                  Retry
                </Button>
              )}
              {card.pageInstead && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid="page-instead-button"
                  onPress={onPageInstead}
                  className="h-8 rounded-full px-3 text-[12px] font-medium"
                >
                  Check this page instead
                </Button>
              )}
            </div>
          )}

          {actionError ? (
            <p
              data-testid="action-error"
              role="alert"
              className="m-0 text-[12px] leading-[16px] text-danger [overflow-wrap:anywhere]"
            >
              {actionError}
            </p>
          ) : null}
        </Alert.Content>
      </Alert>
    );
  }

  const videoMeta = buildVideoMeta(card.video);
  const isFound = card.state === "found" && Boolean(card.video);
  const isChecking = card.state === "checking";

  return (
    <Card
      as="section"
      variant="default"
      data-testid="status-card"
      data-state={card.state}
      aria-busy={card.busy ? "true" : "false"}
      className="gap-3 rounded-[14px] p-3.5"
    >
      <div className="status-live" role="status" aria-live="polite">
        <div className="flex items-center gap-2">
          {isChecking && (
            <Spinner size="sm" color="accent" className="size-3.5 shrink-0" aria-hidden="true" />
          )}
          {isFound && (
            <span
              className="inline-block size-2 shrink-0 rounded-full bg-success ring-4 ring-success-soft"
              aria-hidden="true"
            />
          )}
          {card.state === "empty" && (
            <span
              className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-surface-secondary text-muted"
              aria-hidden="true"
            >
              <NoVideoIcon className="size-3.5" />
            </span>
          )}

          <h2
            data-testid="status-heading"
            className={
              isFound
                ? "m-0 min-w-0 flex-1 text-[12px] font-semibold leading-[16px] text-success-soft-foreground"
                : "m-0 min-w-0 flex-1 text-[13.5px] font-semibold leading-[18px] tracking-[-0.015em] text-foreground"
            }
          >
            {card.heading}
          </h2>
          <ContextChip context={card.context} />
        </div>

        {card.detail ? (
          <p
            data-role="status-detail"
            className="m-0 text-[12px] leading-[17px] text-muted [overflow-wrap:anywhere]"
          >
            {card.detail}
          </p>
        ) : null}
      </div>

      {isFound && (
        <>
          <div className="flex items-center gap-3" data-role="video-card">
            <VideoThumbnail key={card.video.thumbnail || "no-thumb"} src={card.video.thumbnail} />
            <div className="min-w-0 flex-1">
              <h3
                data-testid="video-title"
                className="m-0 line-clamp-2 text-[14.5px] font-semibold leading-[19px] tracking-[-0.02em] text-foreground [overflow-wrap:anywhere]"
              >
                {card.video.title || card.video.url}
              </h3>
              {videoMeta ? (
                <p
                  data-testid="video-meta"
                  className="mt-1 mb-0 truncate text-[12px] leading-[16px] text-muted tabular-nums"
                >
                  {videoMeta}
                </p>
              ) : null}
            </div>
          </div>

          <Button
            type="button"
            variant={downloadDisabled ? "secondary" : "primary"}
            fullWidth
            isDisabled={downloadDisabled}
            data-testid="download-button"
            onPress={onDownload}
            className={
              downloadDisabled
                ? "h-9 rounded-[11px] bg-accent-soft text-[13px] font-semibold text-accent-soft-foreground opacity-90"
                : "h-9 rounded-[11px] text-[13px] font-semibold tracking-[-0.005em] shadow-xs"
            }
          >
            {downloadDisabled ? (
              <Spinner size="sm" color="accent" className="size-3.5" aria-hidden="true" />
            ) : (
              <DownloadIcon className="size-4" />
            )}
            <span>{downloadLabel}</span>
          </Button>
        </>
      )}

      {(card.retry || card.pageInstead) && (
        <div className="flex flex-wrap items-center gap-2" data-role="status-actions">
          {card.retry && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="retry-button"
              onPress={onRetry}
              className="h-8 rounded-full px-3 text-[12px] font-medium"
            >
              <RetryIcon className="size-3.5" />
              Retry
            </Button>
          )}
          {card.pageInstead && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="page-instead-button"
              onPress={onPageInstead}
              className="h-8 rounded-full px-3 text-[12px] font-medium text-foreground"
            >
              Check this page instead
            </Button>
          )}
        </div>
      )}

      {actionError ? (
        <p
          data-testid="action-error"
          role="alert"
          className="m-0 text-[12px] leading-[16px] text-danger [overflow-wrap:anywhere]"
        >
          {actionError}
        </p>
      ) : null}
    </Card>
  );
}
