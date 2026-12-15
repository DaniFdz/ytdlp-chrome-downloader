import { useState } from "react";
import { PlayFrameIcon } from "./Icons.jsx";

const HTTPS_URL_RE = /^https:\/\//i;

function safeHttpsThumbnail(src) {
  if (typeof src !== "string") return null;
  const trimmed = src.trim();
  return HTTPS_URL_RE.test(trimmed) ? trimmed : null;
}

export function VideoThumbnail({ src }) {
  const thumbUrl = safeHttpsThumbnail(src);
  const [loaded, setLoaded] = useState(false);

  return (
    <div className="relative h-[64px] w-[112px] shrink-0 overflow-hidden rounded-[10px] bg-surface-secondary ring-1 ring-border/75">
      <img
        data-testid="video-thumb"
        src={thumbUrl || undefined}
        alt=""
        referrerPolicy="no-referrer"
        decoding="async"
        hidden={!thumbUrl || !loaded}
        onLoad={() => setLoaded(true)}
        onError={() => setLoaded(false)}
        className="absolute inset-0 z-10 block h-full w-full object-cover"
      />
      <span
        data-role="thumb-fallback"
        aria-hidden="true"
        hidden={Boolean(thumbUrl && loaded)}
        className="absolute inset-0 z-0 flex items-center justify-center text-muted"
      >
        <PlayFrameIcon className="h-[22px] w-[36px]" />
      </span>
    </div>
  );
}
