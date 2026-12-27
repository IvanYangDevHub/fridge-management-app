import type { ReactNode } from 'react';
import { isAvatarId, type AvatarId } from './profile';

/** The shared face: eyes, rosy cheeks and a small smile, centred on (x, y). */
const face = (x: number, y: number) => <g transform={`translate(${x} ${y})`}>
  <g fill="#503328" stroke="none">
    <ellipse cx="-11" rx="3" ry="4" /><ellipse cx="11" rx="3" ry="4" />
    <ellipse cx="-16" cy="6" rx="4" ry="2.8" fill="#f59b88" /><ellipse cx="16" cy="6" rx="4" ry="2.8" fill="#f59b88" />
  </g>
  <path d="M-4 4Q0 9 4 4" fill="none" />
</g>;

const portrait = (background: string, children: ReactNode) => <svg className="portrait" xmlns="http://www.w3.org/2000/svg"
  viewBox="0 0 96 96" aria-hidden="true" focusable="false">
  <circle cx="48" cy="48" r="48" fill={background} />
  <g stroke="#503d32" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">{children}</g>
</svg>;

/** #65 illustrations, drawn inline: no image files, nothing fetched, and API strings never become markup. */
const portraits: Record<AvatarId, ReactNode> = {
  onigiri: portrait('#f5e6cc', <>
    <path d="M12 64Q10 56 33 24Q47 5 62 23Q86 56 84 67Q82 80 65 80H29Q15 80 12 64Z" fill="#fffdf3" />
    <path fill="#364d43" d="M34 79V64Q34 60 39 60H57Q62 60 62 64V79Z" />
    <path stroke="#dbbf94" d="M34 36l3-3m7-7 3 2m12 5 2 3m-39 24 2-4m47 11 2-3" />
    {face(48, 48)}
  </>),
  milk: portrait('#d8eaf0', <>
    <path fill="#f9fcf5" d="M22 34 35 20V12H66V21L75 34V77L61 84H22Z" />
    <path fill="#86b8d1" d="M22 34 35 20H65L60 34ZM22 71H60V84H22Z" />
    <path fill="#b3d5e3" d="M60 34 66 21 75 34V77L60 84Z" />
    <path fill="none" d="M60 34H75M36 12H66M65 50V60" />
    <path stroke="white" d="M36 28l4-4m4 4 4-4" />
    {face(41, 51)}
  </>),
  egg: portrait('#ffe7bd', <>
    <path fill="#fffdf5" d="M15 45C24 32 19 14 44 12C65 10 65 29 78 38C94 50 83 71 68 77C55 82 29 89 17 76Q5 62 15 45Z" />
    <circle cx="48" cy="50" r="24" fill="#ffbe37" stroke="#df8a29" />
    <path stroke="#fff4ac" strokeWidth="5" d="M34 41Q37 35 43 34" />
    {face(48, 51)}
  </>),
  tomato: portrait('#ffe1d1', <>
    <path fill="#f67857" d="M48 26C7 10 0 68 34 79Q48 85 64 79C94 66 87 12 48 26Z" />
    <path fill="#639655" d="M47 24Q45 15 51 10L56 13L53 23L70 18L60 28L73 34L54 33L47 42L42 32L25 34L37 26L29 18Z" />
    <path stroke="#ffd1ac" strokeWidth="5" d="M23 47Q24 43 27 41" />
    {face(48, 53)}
  </>),
  cabbage: portrait('#e3edcc', <>
    <path fill="#b6d684" d="M17 55Q8 34 27 29Q30 12 46 18Q63 9 70 29Q87 31 79 56Q74 85 46 82Q17 80 17 55Z" />
    <path fill="#81b574" d="M49 81Q19 87 12 63Q5 39 21 44Q33 47 37 66L49 78Q62 67 62 55Q65 38 80 42Q92 48 80 68Q73 82 49 81Z" />
    <path stroke="#eff7c7" fill="none" d="M19 54Q25 69 43 78M78 51Q71 70 54 78M28 38Q35 28 46 31Q54 20 65 34M46 31L49 37" />
    {face(48, 49)}
  </>),
};

/** A decorative portrait: who it is comes from the text beside it. Unknown or missing ids show the onigiri. */
export function FoodAvatar({ id }: { id?: string | null }) {
  return portraits[isAvatarId(id) ? id : 'onigiri'];
}
