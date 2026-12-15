export function DownloadIcon({ className = "size-4" }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M8 2.25v7.5m0 0L4.75 6.5M8 9.75l3.25-3.25M2.75 11.75v1a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1v-1"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function LinkIcon({ className = "size-3.5" }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M6.75 9.25a3.25 3.25 0 0 0 4.6 0l1.9-1.9a3.25 3.25 0 0 0-4.6-4.6l-1 1M9.25 6.75a3.25 3.25 0 0 0-4.6 0l-1.9 1.9a3.25 3.25 0 0 0 4.6 4.6l1-1"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function GlobeIcon({ className = "size-3" }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <rect x="2" y="2.75" width="12" height="10.5" rx="2.25" stroke="currentColor" strokeWidth="1.4" />
      <path d="M2.5 6.25h11" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  );
}

export function NoVideoIcon({ className = "size-4" }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
      <path d="M3.9 12.1 12.1 3.9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

export function RetryIcon({ className = "size-3.5" }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M13.25 8a5.25 5.25 0 1 1-1.42-3.6M13.25 2.75v2.6h-2.6"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function CheckCircleIcon({ className = "size-3.5" }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M5.5 8.15 7.2 9.85 10.65 6.4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function AlertCircleIcon({ className = "size-3.5" }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.5" />
      <path d="M8 4.8v3.7" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" />
      <circle cx="8" cy="11.15" r="0.85" fill="currentColor" />
    </svg>
  );
}

export function PlayFrameIcon({ className = "w-8 h-5" }) {
  return (
    <svg className={className} viewBox="0 0 36 22" fill="none" aria-hidden="true" focusable="false">
      <rect
        x="1.25"
        y="1.25"
        width="33.5"
        height="19.5"
        rx="4"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeOpacity="0.35"
      />
      <path d="M15.25 7.25v7.5L22.25 11l-7-3.75Z" fill="currentColor" fillOpacity="0.85" />
    </svg>
  );
}
