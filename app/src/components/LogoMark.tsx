const WAVE = "M9 20 18 43 30 26 41 43 51 18";

export function LogoMark({ size = 22, glass = "white" }: { size?: number; glass?: "white" | "indigo" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true" className="logo-mark">
      <path d={WAVE} stroke={glass === "white" ? "#dcd2ff" : "#6150ca"} strokeWidth={7} strokeLinecap="round" strokeLinejoin="round" />
      <path d="M48 48 L58 54 L48 60Z" fill={glass === "white" ? "#67e4ed" : "#007b91"} strokeLinejoin="round" />
    </svg>
  );
}

/** Mark on the dark rounded brand tile (reads the same in both themes). */
export function BrandTile({ size = 28 }: { size?: number }) {
  return (
    <span className="brand-tile" style={{ width: size, height: size, borderRadius: size * 0.29 }}>
      <LogoMark size={Math.round(size * 0.78)} />
    </span>
  );
}
