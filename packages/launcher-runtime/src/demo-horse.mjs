// The shoulder/hip, knee/hock and hoof rotate independently around shared joints.
// The containing page owns pause and reduced-motion preferences.
export const demoHorseStyles = `
.scene{display:block;width:100%;height:auto;overflow:visible}
.scene .horse-flight{transform-origin:340px 190px;animation:horse-flight 1.08s ease-in-out infinite}
.scene .horse-joint{transform-origin:0 0;transform-box:view-box;animation-duration:1.08s;animation-timing-function:cubic-bezier(.45,0,.55,1);animation-iteration-count:infinite}
.scene .fore-upper{animation-name:horse-fore-upper}.scene .fore-knee{animation-name:horse-fore-knee}.scene .fore-hoof{animation-name:horse-fore-hoof}
.scene .hind-upper{animation-name:horse-hind-upper}.scene .hind-hock{animation-name:horse-hind-hock}.scene .hind-cannon{animation-name:horse-hind-cannon}
.scene .fore-far .horse-joint{animation-delay:-.14s}.scene .hind-near .horse-joint{animation-delay:-.48s}.scene .hind-far .horse-joint{animation-delay:-.61s}
.scene .horse-mane{transform-origin:450px 116px;animation:horse-mane .54s ease-in-out infinite alternate}
.scene .horse-tail{transform-origin:243px 189px;animation:horse-tail 1.08s ease-in-out infinite}
.scene .horse-tail-tip{transform-origin:196px 195px;animation:horse-tail-tip .54s ease-in-out infinite alternate}
.scene .horse-shadow{transform-origin:342px 330px;animation:horse-shadow 1.08s ease-in-out infinite}
.scene .horse-track{animation:horse-track 1.08s linear infinite}.scene .horse-dust{animation:horse-dust 1.08s ease-out infinite}
@keyframes horse-flight{0%,100%{transform:translateY(-3px) rotate(-1deg)}22%{transform:translateY(3px) rotate(1deg)}48%{transform:translateY(-6px) rotate(1.5deg)}74%{transform:translateY(-9px) rotate(-1deg)}}
@keyframes horse-fore-upper{0%,100%{transform:rotate(-45deg)}20%{transform:rotate(-5deg)}40%{transform:rotate(32deg)}55%{transform:rotate(20deg)}72%{transform:rotate(-32deg)}87%{transform:rotate(-60deg)}}
@keyframes horse-fore-knee{0%,100%{transform:rotate(10deg)}20%{transform:rotate(0deg)}40%{transform:rotate(8deg)}55%{transform:rotate(100deg)}72%{transform:rotate(112deg)}87%{transform:rotate(45deg)}}
@keyframes horse-fore-hoof{0%,100%{transform:rotate(-8deg)}20%{transform:rotate(12deg)}40%{transform:rotate(-20deg)}55%,72%{transform:rotate(-30deg)}87%{transform:rotate(0deg)}}
@keyframes horse-hind-upper{0%,100%{transform:rotate(-45deg)}20%{transform:rotate(-15deg)}40%{transform:rotate(40deg)}55%{transform:rotate(52deg)}70%{transform:rotate(-30deg)}85%{transform:rotate(-75deg)}}
@keyframes horse-hind-hock{0%,100%{transform:rotate(55deg)}20%{transform:rotate(45deg)}40%{transform:rotate(10deg)}55%{transform:rotate(-15deg)}70%{transform:rotate(100deg)}85%{transform:rotate(105deg)}}
@keyframes horse-hind-cannon{0%,100%{transform:rotate(-10deg)}20%,40%{transform:rotate(-20deg)}55%{transform:rotate(-10deg)}70%{transform:rotate(-90deg)}85%{transform:rotate(-85deg)}}
@keyframes horse-mane{from{transform:rotate(-1.5deg) skewX(-1deg)}to{transform:rotate(2deg) skewX(1deg)}}
@keyframes horse-tail{0%,100%{transform:rotate(-3deg)}50%{transform:rotate(6deg)}}@keyframes horse-tail-tip{from{transform:rotate(-3deg)}to{transform:rotate(4deg)}}
@keyframes horse-shadow{0%,100%{transform:scaleX(.94);opacity:.32}22%{transform:scaleX(1);opacity:.42}74%{transform:scaleX(.86);opacity:.22}}
@keyframes horse-track{to{transform:translateX(-94px)}}@keyframes horse-dust{from{transform:translateX(0);opacity:.4}to{transform:translate(-45px,-7px);opacity:0}}
`;

// Joint groups stay attached; the torso masks the upper attachments of the far legs.
const foreleg = (side, x, y) => `<g class="${side}" transform="translate(${x} ${y})"><g class="horse-joint fore-upper">
<path d="M-9-7C2-12 12-4 10 9L6 42Q5 51 0 51Q-6 50-6 43L-10 13Z"/>
<g transform="translate(0 47)"><g class="horse-joint fore-knee"><path d="M-5-4Q0-8 5-3L4 38Q5 46 0 48Q-5 46-4 39Z"/>
<g transform="translate(0 44)"><g class="horse-joint fore-hoof"><path d="M-4-2L4-2L7 9L13 14Q13 17 9 17L-4 17L-7 11Z"/><path d="M-7 11L7 9L13 14Q13 17 9 17L-4 17Z" fill="#4b707f"/></g></g>
</g></g></g></g>`;

const hindleg = (side, x, y) => `<g class="${side}" transform="translate(${x} ${y})"><g class="horse-joint hind-upper">
<path d="M-11-9C3-14 14-6 12 8L6 33Q2 41-4 37L-11 13Z"/>
<g transform="translate(1 35)"><g class="horse-joint hind-hock"><path d="M-6-5Q1-9 6-3L5 25L2 36Q-2 40-6 34L-6 21Z"/>
<g transform="translate(-2 34)"><g class="horse-joint hind-cannon"><path d="M-4-3L4-3L4 30L8 40L14 44Q14 47 10 47L-3 47L-7 40L-4 30Z"/><path d="M-7 40L8 40L14 44Q14 47 10 47L-3 47Z" fill="#4b707f"/></g></g>
</g></g></g></g>`;

export const demoHorseMarkup = `<svg class="scene" viewBox="0 0 680 410" role="img" aria-labelledby="horse-title horse-description">
<title id="horse-title">奔跑的青鬃</title><desc id="horse-description">银白色的马舒展四肢向前奔跑，青蓝色鬃毛和长尾随风飘动。</desc>
<defs><linearGradient id="demo-horse-coat" x1="0" y1="0" x2=".8" y2="1"><stop stop-color="#f6fbf4"/><stop offset=".54" stop-color="#d4e9e7"/><stop offset="1" stop-color="#8fb7c4"/></linearGradient>
<linearGradient id="demo-horse-hair" x1="1" y1="0" x2="0" y2=".8"><stop stop-color="#9df4dc"/><stop offset=".48" stop-color="#44d4d2"/><stop offset="1" stop-color="#398bc2"/></linearGradient>
<linearGradient id="demo-horse-leg" x1="0" y1="0" x2="1" y2="0"><stop stop-color="#a2c4cf"/><stop offset="1" stop-color="#e0efea"/></linearGradient></defs>
<ellipse class="horse-shadow" cx="342" cy="330" rx="152" ry="7" fill="#020c12" opacity=".32"/>
<path d="M138 333H552" fill="none" stroke="#77b8b6" stroke-opacity=".16"/>
<path class="horse-track" d="M205 344h48m46 0h18m76 0h48m46 0h18m76 0h24" fill="none" stroke="#77b8b6" stroke-opacity=".25" stroke-linecap="round"/>
<g class="horse-dust" fill="none" stroke="#77b8b6" stroke-opacity=".6" stroke-linecap="round"><path d="M197 315h-27m5 8h-45m35-18h-12"/></g>
<g class="horse-flight">
<g class="horse-tail" fill="url(#demo-horse-hair)"><path d="M246 182C220 171 214 192 195 189C177 185 164 173 145 178C166 183 166 198 191 202C211 206 227 198 246 197Z"/>
<g class="horse-tail-tip"><path d="M209 190C178 193 159 219 130 210C151 229 182 213 201 207C176 228 156 226 140 222C163 239 193 221 218 201Z"/></g>
<path d="M238 187C209 181 206 202 184 201" fill="none" stroke="#b5f7e5" stroke-width="1.5" opacity=".6"/></g>
<g fill="#789cae">${hindleg('hind-far', 275, 207)}${foreleg('fore-far', 391, 207)}</g>
<g fill="url(#demo-horse-leg)">${hindleg('hind-near', 258, 206)}</g>
<path d="M239 180C260 164 289 172 315 178C344 186 367 178 392 169C412 163 431 181 426 202C422 224 399 236 374 231C349 223 332 227 309 230C286 232 265 227 251 216C236 207 230 192 239 180Z" fill="url(#demo-horse-coat)"/>
<path d="M369 184C397 174 414 146 432 119C441 106 455 104 468 113L480 131L511 143Q520 148 515 157Q511 163 501 162L476 152C463 157 458 177 441 193C426 209 411 220 395 224Z" fill="url(#demo-horse-coat)"/>
<g fill="url(#demo-horse-leg)">${foreleg('fore-near', 405, 210)}</g>
<path d="M449 113L451 86Q461 94 465 108L473 93L475 121Z" fill="#d9ece7"/><path d="M455 105L455 94L461 107Z" fill="#87adb6"/>
<path class="horse-mane" d="M456 114C436 102 416 116 396 109C398 118 405 123 413 125C392 123 381 139 365 134C369 144 380 150 392 149C380 155 371 174 351 179C379 181 401 168 414 146C427 125 442 121 456 114Z" fill="url(#demo-horse-hair)"/>
<path class="horse-mane" d="M443 116C420 123 415 148 397 156M422 119C405 128 395 140 383 142" fill="none" stroke="#bcf7e5" stroke-width="1.5" opacity=".6"/>
<path d="M255 182C281 175 300 190 321 191M382 203C399 196 414 177 423 160" fill="none" stroke="#f7fcf4" stroke-width="3" stroke-linecap="round" opacity=".65"/>
<path d="M443 141C443 155 435 168 428 173" fill="none" stroke="#97c0c7" stroke-width="1.5" opacity=".65"/>
<path d="M467 133l6-2" fill="none" stroke="#254957" stroke-width="2.7" stroke-linecap="round"/><circle cx="508" cy="150" r="1.8" fill="#557e8b"/>
<path d="M501 158l9-1" fill="none" stroke="#7ca2ad" stroke-width="1.2" stroke-linecap="round"/>
</g></svg>`;
