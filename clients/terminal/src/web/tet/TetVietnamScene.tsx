"use client";
/** Authentic Vietnamese Tết Nguyên Đán celestial vector motifs:
 *  - Ông Táo Quân cưỡi Cá Chép Vàng chầu trời (Kitchen God riding Golden Carp)
 *  - Ông Nam Tào & Ông Bắc Đẩu trên mây xuân (Celestial Court duo)
 */

/** Ông Táo Quân cưỡi Cá Chép Vàng bay lên chầu trời (23 tháng Chạp / Tết Việt Nam). */
export function TetTaoQuanCarpSvg() {
  return (
    <svg viewBox="0 0 132 82" fill="none" width="100%" height="100%" aria-hidden="true">
      {/* Golden trailing cloud wisps */}
      <path
        d="M6 63 H36 C44 63 49 58 49 53 C49 48 44 45 39 46 C36 40 28 38 22 42 C18 40 12 42 11 47 C7 48 4 52 5 57"
        fill="#FEF3C7"
        fillOpacity="0.82"
        stroke="#F59E0B"
        strokeWidth="1.2"
      />
      <path d="M8 70 H54 M24 75 H68" stroke="#FBBF24" strokeWidth="1.4" strokeLinecap="round" opacity="0.65" />

      {/* Golden Carp (Cá Chép Vàng) */}
      {/* Flowing silk tail fin */}
      <path
        d="M36 53 C22 45 14 48 10 56 C18 55 24 57 30 61 C22 65 18 70 14 75 C24 72 32 66 40 60 Z"
        fill="#F97316"
        stroke="#FDE047"
        strokeWidth="0.9"
      />
      {/* Dorsal fin */}
      <path d="M54 44 C64 36 78 36 86 43 C76 44 66 45 56 48 Z" fill="#F59E0B" stroke="#FEF08A" strokeWidth="0.8" />
      {/* Carp body */}
      <path
        d="M34 56 C46 43 74 40 98 46 C110 49 118 54 122 59 C116 64 106 67 94 67 C72 67 48 65 34 56 Z"
        fill="#F59E0B"
        stroke="#B45309"
        strokeWidth="1.2"
      />
      {/* Belly shimmer & golden scales */}
      <path d="M46 61 C66 64 90 64 114 59" stroke="#FEF08A" strokeWidth="2.4" strokeLinecap="round" opacity="0.72" />
      <path d="M56 53 Q60 56 56 59 M66 51 Q70 54 66 57 M76 51 Q80 54 76 57 M86 52 Q90 55 86 58" stroke="#FEF08A" strokeWidth="1" strokeLinecap="round" opacity="0.78" />
      {/* Carp eye & royal whiskers */}
      <circle cx="109" cy="54" r="2.2" fill="#1F1412" />
      <circle cx="109.7" cy="53.3" r="0.7" fill="#FFFFFF" />
      <path d="M118 58 C124 55 128 57 130 61 M116 61 C122 63 126 67 125 71" stroke="#F59E0B" strokeWidth="1.2" strokeLinecap="round" />

      {/* Ông Táo Quân riding the carp */}
      {/* Dragonfly-wing official hat (Mão cánh chuồn) */}
      <path d="M53 16 C43 13 38 15 36 18 C42 19 48 19 54 18" fill="#B91C1C" stroke="#FBBF24" strokeWidth="0.9" />
      <path d="M77 16 C87 13 92 15 94 18 C88 19 82 19 76 18" fill="#B91C1C" stroke="#FBBF24" strokeWidth="0.9" />
      <path d="M56 19 C56 11 60 8 65 8 C70 8 74 11 74 19 Z" fill="#B91C1C" stroke="#FBBF24" strokeWidth="1.1" />
      <circle cx="65" cy="14" r="2.2" fill="#FDE047" />
      {/* Friendly face & white beard */}
      <circle cx="65" cy="24" r="6.8" fill="#FDE6C4" stroke="#B45309" strokeWidth="0.7" />
      <circle cx="62.5" cy="23.2" r="1" fill="#1F1412" />
      <circle cx="67.5" cy="23.2" r="1" fill="#1F1412" />
      <circle cx="60.5" cy="25.2" r="1.3" fill="#FB7185" opacity="0.55" />
      <circle cx="69.5" cy="25.2" r="1.3" fill="#FB7185" opacity="0.55" />
      <path d="M60 28 C62 35 68 35 70 28 C68 31 62 31 60 28 Z" fill="#FFFFFF" stroke="#E5E7EB" strokeWidth="0.5" />
      {/* Crimson ceremonial robe & jade belt */}
      <path d="M52 46 C53 33 58 29 65 29 C72 29 77 33 79 46 Z" fill="#DC2626" stroke="#F59E0B" strokeWidth="1.1" />
      <path d="M56 39 H75" stroke="#FDE047" strokeWidth="2.4" strokeLinecap="round" />
      <circle cx="65.5" cy="39" r="2.1" fill="#10B981" stroke="#FEF08A" strokeWidth="0.7" />
      {/* Ceremonial tablet (Hốt chầu) held forward */}
      <path d="M74 37 L86 29 L89 32 L76 41 Z" fill="#FEF08A" stroke="#B45309" strokeWidth="0.9" />
    </svg>
  );
}

/** Ông Nam Tào (áo đỏ, mão quan, tay cầm Sổ Sinh & bút lông) bồng bềnh trên mây xuân. */
export function TetNamTaoSvg() {
  return (
    <svg viewBox="0 0 92 108" fill="none" width="100%" height="100%" aria-hidden="true">
      {/* Auspicious golden cloud base */}
      <path
        d="M12 86 H78 C84 86 88 82 88 77 C88 72 84 68 78 68 C76 68 75 68 73 69 C71 61 63 56 54 56 C47 56 41 60 38 65 C34 62 28 62 24 65 C18 65 13 69 12 75 C8 76 6 79 7 83 C8 85 10 86 12 86 Z"
        fill="#FEF3C7"
        fillOpacity="0.9"
        stroke="#D97706"
        strokeWidth="1.2"
      />
      {/* Official crimson dragonfly-wing hat */}
      <path d="M34 21 C22 18 16 20 14 23 C21 24 28 24 35 23" fill="#B91C1C" stroke="#FBBF24" strokeWidth="1" />
      <path d="M58 21 C70 18 76 20 78 23 C71 24 64 24 57 23" fill="#B91C1C" stroke="#FBBF24" strokeWidth="1" />
      <path d="M36 25 C36 14 41 10 46 10 C51 10 56 14 56 25 Z" fill="#991B1B" stroke="#FBBF24" strokeWidth="1.1" />
      <circle cx="46" cy="18" r="2.6" fill="#FDE047" />
      {/* Warm joyful face */}
      <circle cx="46" cy="32" r="8.5" fill="#FDE6C4" stroke="#B45309" strokeWidth="0.8" />
      <circle cx="43" cy="31" r="1.2" fill="#1F1412" />
      <circle cx="49" cy="31" r="1.2" fill="#1F1412" />
      <path d="M43 35.5 Q46 38 49 35.5" stroke="#991B1B" strokeWidth="1.1" strokeLinecap="round" />
      <circle cx="40.5" cy="33.5" r="1.5" fill="#FB7185" opacity="0.55" />
      <circle cx="51.5" cy="33.5" r="1.5" fill="#FB7185" opacity="0.55" />
      {/* Red mandarin robe */}
      <path d="M28 66 C30 46 36 40 46 40 C56 40 62 46 64 66 Z" fill="#DC2626" stroke="#F59E0B" strokeWidth="1.2" />
      <path d="M35 41 L46 50 L57 41" stroke="#FDE047" strokeWidth="1.4" fill="none" />
      <rect x="34" y="53" width="24" height="3.6" rx="1.6" fill="#FBBF24" />
      <circle cx="46" cy="54.8" r="2.3" fill="#B91C1C" stroke="#FEF08A" strokeWidth="0.8" />
      {/* Book of Life (Sổ Sinh đỏ) + calligraphy brush */}
      <rect x="20" y="47" width="14" height="17" rx="1.8" transform="rotate(-10 27 55)" fill="#991B1B" stroke="#FDE047" strokeWidth="1.1" />
      <line x1="24" y1="51" x2="29" y2="50" stroke="#FEF08A" strokeWidth="1.1" />
      <line x1="24.5" y1="55" x2="30" y2="54" stroke="#FEF08A" strokeWidth="1.1" />
      <path d="M62 48 L71 38" stroke="#78350F" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M71 38 L74 34 L73 39 Z" fill="#1F1412" />
      {/* Seal caption */}
      <rect x="22" y="90" width="48" height="14" rx="7" fill="#B91C1C" fillOpacity="0.9" stroke="#FBBF24" strokeWidth="1" />
      <text x="46" y="100" textAnchor="middle" fill="#FEF3C7" fontSize="8.2" fontWeight="700" fontFamily="sans-serif">
        Nam Tào
      </text>
    </svg>
  );
}

/** Ông Bắc Đẩu (áo xanh ngọc viền vàng, dải lụa tím sen, cầm quạt giấy & Sổ Tử) trên mây xuân. */
export function TetBacDauSvg() {
  return (
    <svg viewBox="0 0 92 108" fill="none" width="100%" height="100%" aria-hidden="true">
      {/* Auspicious golden cloud base */}
      <path
        d="M12 86 H78 C84 86 88 82 88 77 C88 72 84 68 78 68 C76 68 75 68 73 69 C71 61 63 56 54 56 C47 56 41 60 38 65 C34 62 28 62 24 65 C18 65 13 69 12 75 C8 76 6 79 7 83 C8 85 10 86 12 86 Z"
        fill="#FEF3C7"
        fillOpacity="0.9"
        stroke="#D97706"
        strokeWidth="1.2"
      />
      {/* Flowing lotus-pink silk ribbon behind shoulders */}
      <path
        d="M24 58 C14 52 14 40 24 38 C30 37 32 42 36 44 M68 58 C78 52 78 40 68 38 C62 37 60 42 56 44"
        stroke="#EC4899"
        strokeWidth="3.2"
        strokeLinecap="round"
        opacity="0.72"
      />
      {/* Ornate celestial crown / hat */}
      <path d="M35 21 C24 17 18 18 15 22 C22 23 29 23 36 22" fill="#0F766E" stroke="#FBBF24" strokeWidth="1" />
      <path d="M57 21 C68 17 74 18 77 22 C70 23 63 23 56 22" fill="#0F766E" stroke="#FBBF24" strokeWidth="1" />
      <path d="M36 25 C36 14 41 9 46 9 C51 9 56 14 56 25 Z" fill="#0D9488" stroke="#FDE047" strokeWidth="1.1" />
      <circle cx="46" cy="17" r="2.7" fill="#FB7185" stroke="#FEF08A" strokeWidth="0.9" />
      {/* Expressive Cô Đẩu face */}
      <circle cx="46" cy="32" r="8.5" fill="#FDE6C4" stroke="#B45309" strokeWidth="0.8" />
      <path d="M41 29.5 Q43 28.2 44.8 29.6 M47.2 29.6 Q49 28.2 51 29.5" stroke="#1F1412" strokeWidth="0.95" strokeLinecap="round" />
      <circle cx="43" cy="31.3" r="1.15" fill="#1F1412" />
      <circle cx="49" cy="31.3" r="1.15" fill="#1F1412" />
      <path d="M43.5 35.6 Q46 37.6 48.8 35.3" stroke="#E11D48" strokeWidth="1.2" strokeLinecap="round" />
      <circle cx="40.5" cy="33.6" r="1.6" fill="#FB7185" opacity="0.65" />
      <circle cx="51.5" cy="33.6" r="1.6" fill="#FB7185" opacity="0.65" />
      {/* Jade-teal ceremonial robe with gold trim */}
      <path d="M28 66 C30 46 36 40 46 40 C56 40 62 46 64 66 Z" fill="#0D9488" stroke="#FBBF24" strokeWidth="1.2" />
      <path d="M35 41 L46 50 L57 41" stroke="#FDE047" strokeWidth="1.4" fill="none" />
      <rect x="34" y="53" width="24" height="3.6" rx="1.6" fill="#FBBF24" />
      <circle cx="46" cy="54.8" r="2.3" fill="#EC4899" stroke="#FEF08A" strokeWidth="0.8" />
      {/* Open crimson-gold paper fan (Quạt giấy) */}
      <path d="M60 55 L74 44 A16 16 0 0 1 78 58 Z" fill="#DC2626" stroke="#FDE047" strokeWidth="1.1" />
      <path d="M60 55 L76 50 M60 55 L77 54" stroke="#FEF08A" strokeWidth="0.7" />
      {/* Scroll / Sổ Tử */}
      <rect x="20" y="48" width="13" height="16" rx="1.8" transform="rotate(8 26 56)" fill="#1E293B" stroke="#FBBF24" strokeWidth="1.1" />
      <line x1="23" y1="53" x2="29" y2="54" stroke="#FDE047" strokeWidth="1.1" />
      {/* Seal caption */}
      <rect x="22" y="90" width="48" height="14" rx="7" fill="#0F766E" fillOpacity="0.92" stroke="#FBBF24" strokeWidth="1" />
      <text x="46" y="100" textAnchor="middle" fill="#FEF3C7" fontSize="8.2" fontWeight="700" fontFamily="sans-serif">
        Bắc Đẩu
      </text>
    </svg>
  );
}
