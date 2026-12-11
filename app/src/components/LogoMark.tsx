export function LogoMark({ size = 22 }: { size?: number }) {
  return (
    <img src={`${import.meta.env.BASE_URL}wange-studio-icon.png`} width={size} height={size}
      alt="" draggable={false} className="logo-mark" style={{ borderRadius: size * .23 }} />
  );
}

/** Mark on the dark rounded brand tile (reads the same in both themes). */
export function BrandTile({ size = 28 }: { size?: number }) {
  return (
    <span className="brand-tile" style={{ width: size, height: size, borderRadius: size * 0.29 }}>
      <LogoMark size={size} />
    </span>
  );
}
