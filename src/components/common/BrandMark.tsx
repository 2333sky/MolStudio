export function BrandMark({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="ms-brand-mark"
    >
      <path
        d="M12 2.75 20.25 7.5v9L12 21.25 3.75 16.5v-9L12 2.75Z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
        opacity="0.45"
      />
      <path
        d="M12 9.4 7.9 14m4.1-4.6 4.1 4.6M8.6 14.8h6.8"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
      <circle cx="12" cy="7.4" r="2.3" fill="currentColor" />
      <circle cx="7.2" cy="15.2" r="1.7" fill="currentColor" />
      <circle cx="16.8" cy="15.2" r="1.7" fill="currentColor" />
    </svg>
  );
}
