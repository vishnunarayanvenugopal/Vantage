/**
 * Genderless, faceless 3-view (Side, Front, Back) sculpted 3D muscle & tendon diagram.
 * Muscle highlights pass through an RGB luminance mask so 3D muscle striations
 * shine through while background (#0f172a) and white tendons/fascia remain untouched.
 */
export const figureMarkup = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="130 24 1180 726" id="svg8" data-both="130 24 1180 726" data-front="488 24 400 726" data-back="902 24 400 726" data-side="140 24 300 726">
  <defs>
    <filter id="muscle-feather" x="-20%" y="-20%" width="140%" height="140%">
      <feGaussianBlur stdDeviation="4" />
    </filter>
    <filter id="muscle-luma-mask" color-interpolation-filters="sRGB">
      <feColorMatrix type="matrix" values="
        0.33 0.33 0.33 0 0
        0.33 0.33 0.33 0 0
        0.33 0.33 0.33 0 0
        0    0    0    1 0" />
      <feComponentTransfer>
        <feFuncR type="table" tableValues="0 0 0.95 1 1 1 0.82 0.12 0" />
        <feFuncG type="table" tableValues="0 0 0.95 1 1 1 0.82 0.12 0" />
        <feFuncB type="table" tableValues="0 0 0.95 1 1 1 0.82 0.12 0" />
      </feComponentTransfer>
    </filter>
    <mask id="muscle-fiber-mask" maskUnits="userSpaceOnUse" x="0" y="0" width="1376" height="768">
      <image href="/figures/genderless-mannequin-3d.jpg" x="0" y="0" width="1376" height="768" filter="url(#muscle-luma-mask)" />
    </mask>
  </defs>

  <image class="region-base-image" href="/figures/genderless-mannequin-3d.jpg" x="0" y="0" width="1376" height="768" />

  <g class="region-fiber-tint" mask="url(#muscle-fiber-mask)">
    <g filter="url(#muscle-feather)">
      <!-- FRONT VIEW (centerline x = 688) -->
      <path data-view="front" data-shape="Middle chest" data-side="right" d="M686,166 C658,162 624,170 612,194 C610,214 620,228 640,234 L686,222 Z"><title>Middle chest</title></path>
      <path data-view="front" data-shape="Middle chest" data-side="left" d="M690,166 C718,162 752,170 764,194 C766,214 756,228 736,234 L690,222 Z"><title>Middle chest</title></path>

      <path data-view="front" data-shape="Lower chest" data-side="right" d="M686,220 L634,230 C638,242 658,248 686,242 Z"><title>Lower chest</title></path>
      <path data-view="front" data-shape="Lower chest" data-side="left" d="M690,220 L742,230 C738,242 718,248 690,242 Z"><title>Lower chest</title></path>

      <path data-view="front" data-shape="Front delts" data-side="right" d="M626,164 C606,164 588,178 584,202 C586,218 598,226 612,220 C616,200 620,180 626,164 Z"><title>Front delts</title></path>
      <path data-view="front" data-shape="Front delts" data-side="left" d="M750,164 C770,164 788,178 792,202 C790,218 778,226 764,220 C760,200 756,180 750,164 Z"><title>Front delts</title></path>

      <path data-view="front" data-shape="Side delts" data-side="right" d="M594,172 C580,182 574,200 578,220 C584,222 590,216 594,204 Z"><title>Side delts</title></path>
      <path data-view="front" data-shape="Side delts" data-side="left" d="M782,172 C796,182 802,200 798,220 C792,222 786,216 782,204 Z"><title>Side delts</title></path>

      <path data-view="front" data-shape="Traps" data-side="right" d="M662,138 L630,158 L656,164 L674,150 Z"><title>Traps</title></path>
      <path data-view="front" data-shape="Traps" data-side="left" d="M714,138 L746,158 L720,164 L702,150 Z"><title>Traps</title></path>

      <path data-view="front" data-shape="Biceps" data-side="right" d="M586,224 C604,226 608,256 600,292 C590,306 574,304 568,286 C568,258 576,234 586,224 Z"><title>Biceps</title></path>
      <path data-view="front" data-shape="Biceps" data-side="left" d="M790,224 C772,226 768,256 776,292 C786,306 802,304 808,286 C808,258 800,234 790,224 Z"><title>Biceps</title></path>

      <path data-view="front" data-shape="Forearms" data-side="right" d="M570,298 C588,302 586,336 572,378 C560,390 544,386 542,368 C546,338 556,310 570,298 Z"><title>Forearms</title></path>
      <path data-view="front" data-shape="Forearms" data-side="left" d="M806,298 C788,302 790,336 804,378 C816,390 832,386 834,368 C830,338 820,310 806,298 Z"><title>Forearms</title></path>

      <path data-view="front" data-shape="Lower abs" data-side="right" d="M686,242 L656,244 C652,288 656,342 668,382 L686,384 Z"><title>Lower abs</title></path>
      <path data-view="front" data-shape="Lower abs" data-side="left" d="M690,242 L720,244 C724,288 720,342 708,382 L690,384 Z"><title>Lower abs</title></path>

      <path data-view="front" data-shape="Obliques" data-side="right" d="M652,244 L628,242 C622,282 626,328 642,366 L662,370 C652,332 650,286 652,244 Z"><title>Obliques</title></path>
      <path data-view="front" data-shape="Obliques" data-side="left" d="M724,244 L748,242 C754,282 750,328 734,366 L714,370 C724,332 726,286 724,244 Z"><title>Obliques</title></path>

      <path data-view="front" data-shape="Quadriceps" data-side="right" d="M616,386 L666,402 C672,456 668,518 656,558 L618,548 C608,500 608,438 616,386 Z"><title>Quadriceps</title></path>
      <path data-view="front" data-shape="Quadriceps" data-side="left" d="M760,386 L710,402 C704,456 708,518 720,558 L758,548 C768,500 768,438 760,386 Z"><title>Quadriceps</title></path>

      <path data-view="front" data-shape="Calves" data-side="right" d="M616,584 L662,586 C662,626 654,664 644,690 L624,688 C614,654 612,618 616,584 Z"><title>Calves</title></path>
      <path data-view="front" data-shape="Calves" data-side="left" d="M760,584 L714,586 C714,626 722,664 732,690 L752,688 C762,654 764,618 760,584 Z"><title>Calves</title></path>

      <!-- BACK VIEW (centerline x = 1102) -->
      <path data-view="back" data-shape="Traps" data-side="left" d="M1100,126 L1072,134 L1038,166 L1072,196 L1088,266 L1100,282 Z"><title>Traps</title></path>
      <path data-view="back" data-shape="Traps" data-side="right" d="M1104,126 L1132,134 L1166,166 L1132,196 L1116,266 L1104,282 Z"><title>Traps</title></path>

      <path data-view="back" data-shape="Rear delts" data-side="left" d="M1036,172 C1014,174 998,190 998,214 C1008,224 1026,220 1040,206 Z"><title>Rear delts</title></path>
      <path data-view="back" data-shape="Rear delts" data-side="right" d="M1168,172 C1190,174 1206,190 1206,214 C1196,224 1178,220 1164,206 Z"><title>Rear delts</title></path>

      <path data-view="back" data-shape="Side delts" data-side="left" d="M1008,174 C994,184 988,202 992,220 C998,222 1004,216 1008,204 Z"><title>Side delts</title></path>
      <path data-view="back" data-shape="Side delts" data-side="right" d="M1196,174 C1210,184 1216,202 1212,220 C1206,222 1200,216 1196,204 Z"><title>Side delts</title></path>

      <path data-view="back" data-shape="Rhomboids" data-side="left" d="M1070,192 L1036,204 L1042,242 L1084,244 Z"><title>Rhomboids</title></path>
      <path data-view="back" data-shape="Rhomboids" data-side="right" d="M1134,192 L1168,204 L1162,242 L1120,244 Z"><title>Rhomboids</title></path>

      <path data-view="back" data-shape="Lats" data-side="left" d="M1032,238 L1086,246 L1092,332 L1048,344 C1032,308 1028,270 1032,238 Z"><title>Lats</title></path>
      <path data-view="back" data-shape="Lats" data-side="right" d="M1172,238 L1118,246 L1112,332 L1156,344 C1172,308 1176,270 1172,238 Z"><title>Lats</title></path>

      <path data-view="back" data-shape="Lower back" data-side="left" d="M1100,284 L1084,292 L1070,338 L1082,366 L1100,372 Z"><title>Lower back</title></path>
      <path data-view="back" data-shape="Lower back" data-side="right" d="M1104,284 L1120,292 L1134,338 L1122,366 L1104,372 Z"><title>Lower back</title></path>

      <path data-view="back" data-shape="Triceps" data-side="left" d="M994,224 C1014,226 1020,254 1012,292 C1004,310 986,312 978,296 C976,268 982,240 994,224 Z"><title>Triceps</title></path>
      <path data-view="back" data-shape="Triceps" data-side="right" d="M1210,224 C1190,226 1184,254 1192,292 C1200,310 1218,312 1226,296 C1228,268 1222,240 1210,224 Z"><title>Triceps</title></path>

      <path data-view="back" data-shape="Forearms" data-side="left" d="M984,300 C1002,304 998,338 984,380 C972,392 956,388 954,370 C958,340 968,312 984,300 Z"><title>Forearms</title></path>
      <path data-view="back" data-shape="Forearms" data-side="right" d="M1220,300 C1202,304 1206,338 1220,380 C1232,392 1248,388 1250,370 C1246,340 1236,312 1220,300 Z"><title>Forearms</title></path>

      <path data-view="back" data-shape="Glutes" data-side="left" d="M1100,362 L1048,354 C1028,376 1026,416 1040,446 C1060,456 1086,452 1100,438 Z"><title>Glutes</title></path>
      <path data-view="back" data-shape="Glutes" data-side="right" d="M1104,362 L1156,354 C1176,376 1178,416 1164,446 C1144,456 1118,452 1104,438 Z"><title>Glutes</title></path>

      <path data-view="back" data-shape="Hamstrings" data-side="left" d="M1036,448 L1094,446 C1094,492 1088,534 1078,566 L1038,562 C1030,524 1030,484 1036,448 Z"><title>Hamstrings</title></path>
      <path data-view="back" data-shape="Hamstrings" data-side="right" d="M1168,448 L1110,446 C1110,492 1116,534 1126,566 L1166,562 C1174,524 1174,484 1168,448 Z"><title>Hamstrings</title></path>

      <path data-view="back" data-shape="Calves" data-side="left" d="M1034,582 L1090,582 C1092,624 1084,664 1072,692 L1046,690 C1032,656 1028,618 1034,582 Z"><title>Calves</title></path>
      <path data-view="back" data-shape="Calves" data-side="right" d="M1170,582 L1114,582 C1112,624 1120,664 1132,692 L1158,690 C1172,656 1176,618 1170,582 Z"><title>Calves</title></path>

      <!-- SIDE PROFILE VIEW -->
      <path data-view="side" data-shape="Middle chest" d="M292,170 C318,170 336,188 338,210 C338,228 322,240 300,240 C290,222 288,194 292,170 Z"><title>Middle chest</title></path>
      <path data-view="side" data-shape="Front delts" d="M272,164 C290,164 302,178 298,202 C290,212 278,208 272,194 Z"><title>Front delts</title></path>
      <path data-view="side" data-shape="Side delts" d="M250,164 C268,162 278,178 274,206 C262,212 248,204 246,184 Z"><title>Side delts</title></path>
      <path data-view="side" data-shape="Rear delts" d="M230,170 C244,168 252,182 248,206 C236,210 226,198 226,182 Z"><title>Rear delts</title></path>
      <path data-view="side" data-shape="Biceps" d="M270,216 C284,218 288,248 282,282 C272,288 262,276 262,250 Z"><title>Biceps</title></path>
      <path data-view="side" data-shape="Triceps" d="M234,220 C254,222 260,254 252,292 C238,298 226,284 224,254 Z"><title>Triceps</title></path>
      <path data-view="side" data-shape="Forearms" d="M250,292 C272,294 276,330 270,366 C256,370 244,352 244,322 Z"><title>Forearms</title></path>
      <path data-view="side" data-shape="Lats" d="M244,234 L276,240 L274,318 L248,310 Z"><title>Lats</title></path>
      <path data-view="side" data-shape="Lower abs" d="M312,242 L334,246 C336,288 334,334 326,368 L310,362 Z"><title>Lower abs</title></path>
      <path data-view="side" data-shape="Obliques" d="M280,242 L310,246 L308,354 L278,342 Z"><title>Obliques</title></path>
      <path data-view="side" data-shape="Glutes" d="M224,356 L264,362 L262,438 L228,432 C218,408 218,380 224,356 Z"><title>Glutes</title></path>
      <path data-view="side" data-shape="Quadriceps" d="M296,428 L330,412 C336,464 328,518 312,554 L282,540 C284,498 290,460 296,428 Z"><title>Quadriceps</title></path>
      <path data-view="side" data-shape="Hamstrings" d="M236,440 L274,444 L268,546 L240,542 Z"><title>Hamstrings</title></path>
      <path data-view="side" data-shape="Calves" d="M228,576 L272,580 C272,622 262,662 250,690 L234,686 C224,650 222,610 228,576 Z"><title>Calves</title></path>
    </g>
  </g>
</svg>`;
