export function SmLogo({ size = 36, id = 'sm-logo' }: { size?: number; id?: string }) {
  const gid = id + '-grad';
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true" className="sm-brand__mark">
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">
          <stop stopColor="var(--accent-hi)" />
          <stop offset="1" stopColor="var(--accent-strong)" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="9" fill={'url(#' + gid + ')'} />
      <path d="M10 8v16M22 8v6a5 5 0 0 1-5 5h-4a5 5 0 0 0-5 5" stroke="var(--on-accent)" strokeWidth="2.2" strokeLinecap="round" />
      <circle cx="10" cy="8" r="2.8" fill="var(--on-accent)" />
      <circle cx="22" cy="8" r="2.8" fill="var(--on-accent)" />
      <circle cx="10" cy="24" r="2.8" fill="var(--on-accent)" />
      <circle cx="22" cy="14" r="2.8" fill="var(--on-accent)" />
    </svg>
  );
}
