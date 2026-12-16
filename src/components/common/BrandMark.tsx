export function BrandMark({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 2.4 20.4 7.2v9.6L12 21.6 3.6 16.8V7.2L12 2.4Z"
        stroke="currentColor"
        strokeWidth="1.3"
        opacity="0.5"
      />
      <circle cx="12" cy="7" r="2.15" fill="currentColor" />
      <circle cx="16.7" cy="14.4" r="1.65" fill="currentColor" opacity="0.72" />
      <circle cx="7.3" cy="14.4" r="1.65" fill="currentColor" opacity="0.72" />
      <path
        d="M12 9.1 15.5 13.4M12 9.1 8.5 13.4M9 14.4h6"
        stroke="currentColor"
        strokeWidth="1.15"
        opacity="0.62"
      />
    </svg>
  );
}
