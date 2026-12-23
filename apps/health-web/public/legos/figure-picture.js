/**
 * Genderless, faceless 3-view (Side, Front, Back) sculpted 3D muscle & tendon diagram.
 * Muscle highlights pass through an RGB luminance mask so 3D muscle striations
 * shine through while background (#0f172a) and white tendons/fascia remain untouched.
 */
export const figureMarkup = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="130 24 1180 726" id="svg8" data-both="130 24 1180 726" data-front="488 24 400 726" data-back="902 24 400 726" data-side="140 24 300 726">
  <defs>
    <filter id="muscle-feather" x="-20%" y="-20%" width="140%" height="140%">
      <feGaussianBlur stdDeviation="3.5" />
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
      <path data-view="front" data-shape="Middle chest" data-side="right" d="M686,170 C658,168 626,174 614,196 C612,212 622,224 640,228 L686,220 Z"><title>Middle chest</title></path>
      <path data-view="front" data-shape="Middle chest" data-side="left" d="M690,170 C718,168 750,174 762,196 C764,212 754,224 736,228 L690,220 Z"><title>Middle chest</title></path>

      <path data-view="front" data-shape="Lower chest" data-side="right" d="M686,218 L630,224 C636,238 656,243 686,239 Z"><title>Lower chest</title></path>
      <path data-view="front" data-shape="Lower chest" data-side="left" d="M690,218 L746,224 C740,238 720,243 690,239 Z"><title>Lower chest</title></path>

      <path data-view="front" data-shape="Front delts" data-side="right" d="M626,166 C608,166 596,178 594,202 C594,218 602,226 614,220 C618,200 622,180 626,166 Z"><title>Front delts</title></path>
      <path data-view="front" data-shape="Front delts" data-side="left" d="M750,166 C768,166 780,178 782,202 C782,218 774,226 762,220 C758,200 754,180 750,166 Z"><title>Front delts</title></path>

      <path data-view="front" data-shape="Side delts" data-side="right" d="M594,172 C578,182 572,202 576,224 C584,226 590,218 594,204 Z"><title>Side delts</title></path>
      <path data-view="front" data-shape="Side delts" data-side="left" d="M782,172 C798,182 804,202 800,224 C792,226 786,218 782,204 Z"><title>Side delts</title></path>

      <path data-view="front" data-shape="Traps" data-side="right" d="M662,138 L628,158 L656,166 L674,150 Z"><title>Traps</title></path>
      <path data-view="front" data-shape="Traps" data-side="left" d="M714,138 L748,158 L720,166 L702,150 Z"><title>Traps</title></path>

      <path data-view="front" data-shape="Biceps" data-side="right" d="M590,220 C610,224 610,256 594,296 C582,306 566,300 562,282 C568,252 578,230 590,220 Z"><title>Biceps</title></path>
      <path data-view="front" data-shape="Biceps" data-side="left" d="M786,220 C766,224 766,256 782,296 C794,306 810,300 814,282 C808,252 798,230 786,220 Z"><title>Biceps</title></path>

      <path data-view="front" data-shape="Forearms" data-side="right" d="M564,296 C586,302 576,340 558,382 C544,390 528,384 528,366 C538,334 550,308 564,296 Z"><title>Forearms</title></path>
      <path data-view="front" data-shape="Forearms" data-side="left" d="M812,296 C790,302 800,340 818,382 C832,390 848,384 848,366 C838,334 826,308 812,296 Z"><title>Forearms</title></path>

      <path data-view="front" data-shape="Lower abs" data-side="right" d="M686,242 L656,244 C652,288 656,342 668,382 L686,384 Z"><title>Lower abs</title></path>
      <path data-view="front" data-shape="Lower abs" data-side="left" d="M690,242 L720,244 C724,288 720,342 708,382 L690,384 Z"><title>Lower abs</title></path>

      <path data-view="front" data-shape="Obliques" data-side="right" d="M652,244 L628,242 C622,282 626,328 642,366 L662,370 C652,332 650,286 652,244 Z"><title>Obliques</title></path>
      <path data-view="front" data-shape="Obliques" data-side="left" d="M724,244 L748,242 C754,282 750,328 734,366 L714,370 C724,332 726,286 724,244 Z"><title>Obliques</title></path>

      <path data-view="front" data-shape="Quadriceps" data-side="right" d="M616,386 L666,402 C672,456 668,518 656,558 L618,548 C608,500 608,438 616,386 Z"><title>Quadriceps</title></path>
      <path data-view="front" data-shape="Quadriceps" data-side="left" d="M760,386 L710,402 C704,456 708,518 720,558 L758,548 C768,500 768,438 760,386 Z"><title>Quadriceps</title></path>

      <path data-view="front" data-shape="Calves" data-side="right" d="M618,584 L660,586 C660,626 652,664 644,690 L626,688 C616,654 614,618 618,584 Z"><title>Calves</title></path>
      <path data-view="front" data-shape="Calves" data-side="left" d="M758,584 L716,586 C716,626 724,664 732,690 L750,688 C760,654 762,618 758,584 Z"><title>Calves</title></path>

      <!-- BACK VIEW (centerline x = 1102) -->
      <path data-view="back" data-shape="Traps" data-side="left" d="M1100,126 L1072,134 L1038,166 L1072,196 L1088,266 L1100,282 Z"><title>Traps</title></path>
      <path data-view="back" data-shape="Traps" data-side="right" d="M1104,126 L1132,134 L1166,166 L1132,196 L1116,266 L1104,282 Z"><title>Traps</title></path>

      <path data-view="back" data-shape="Rear delts" data-side="left" d="M1040,170 C1020,170 1006,184 1004,212 C1014,222 1030,218 1044,204 Z"><title>Rear delts</title></path>
      <path data-view="back" data-shape="Rear delts" data-side="right" d="M1164,170 C1184,170 1198,184 1200,212 C1190,222 1174,218 1160,204 Z"><title>Rear delts</title></path>

      <path data-view="back" data-shape="Side delts" data-side="left" d="M1004,174 C988,184 984,202 988,220 C994,222 1000,216 1004,204 Z"><title>Side delts</title></path>
      <path data-view="back" data-shape="Side delts" data-side="right" d="M1200,174 C1216,184 1220,202 1216,220 C1210,222 1204,216 1200,204 Z"><title>Side delts</title></path>

      <path data-view="back" data-shape="Rhomboids" data-side="left" d="M1070,192 L1038,204 L1042,240 L1084,244 Z"><title>Rhomboids</title></path>
      <path data-view="back" data-shape="Rhomboids" data-side="right" d="M1134,192 L1166,204 L1162,240 L1120,244 Z"><title>Rhomboids</title></path>

      <path data-view="back" data-shape="Lats" data-side="left" d="M1026,222 L1044,234 L1086,246 L1092,332 L1048,344 C1030,308 1022,262 1026,222 Z"><title>Lats</title></path>
      <path data-view="back" data-shape="Lats" data-side="right" d="M1178,222 L1160,234 L1118,246 L1112,332 L1156,344 C1174,308 1182,262 1178,222 Z"><title>Lats</title></path>

      <path data-view="back" data-shape="Lower back" data-side="left" d="M1100,284 L1076,294 L1062,338 L1078,366 L1100,372 Z"><title>Lower back</title></path>
      <path data-view="back" data-shape="Lower back" data-side="right" d="M1104,284 L1128,294 L1142,338 L1126,366 L1104,372 Z"><title>Lower back</title></path>

      <path data-view="back" data-shape="Triceps" data-side="left" d="M1002,218 C1022,224 1020,256 1004,298 C992,310 974,306 970,288 C974,260 986,232 1002,218 Z"><title>Triceps</title></path>
      <path data-view="back" data-shape="Triceps" data-side="right" d="M1202,218 C1182,224 1184,256 1200,298 C1212,310 1230,306 1234,288 C1230,260 1218,232 1202,218 Z"><title>Triceps</title></path>

      <path data-view="back" data-shape="Forearms" data-side="left" d="M976,298 C996,304 988,342 970,384 C956,392 940,386 942,368 C950,336 962,310 976,298 Z"><title>Forearms</title></path>
      <path data-view="back" data-shape="Forearms" data-side="right" d="M1228,298 C1208,304 1216,342 1234,384 C1248,392 1264,386 1262,368 C1254,336 1242,310 1228,298 Z"><title>Forearms</title></path>

      <path data-view="back" data-shape="Glutes" data-side="left" d="M1100,362 L1048,354 C1028,376 1026,416 1040,446 C1060,456 1086,452 1100,438 Z"><title>Glutes</title></path>
      <path data-view="back" data-shape="Glutes" data-side="right" d="M1104,362 L1156,354 C1176,376 1178,416 1164,446 C1144,456 1118,452 1104,438 Z"><title>Glutes</title></path>

      <path data-view="back" data-shape="Hamstrings" data-side="left" d="M1036,448 L1094,446 C1094,492 1088,534 1078,566 L1038,562 C1030,524 1030,484 1036,448 Z"><title>Hamstrings</title></path>
      <path data-view="back" data-shape="Hamstrings" data-side="right" d="M1168,448 L1110,446 C1110,492 1116,534 1126,566 L1166,562 C1174,524 1174,484 1168,448 Z"><title>Hamstrings</title></path>

      <path data-view="back" data-shape="Calves" data-side="left" d="M1034,582 L1090,582 C1092,624 1084,664 1072,692 L1046,690 C1032,656 1028,618 1034,582 Z"><title>Calves</title></path>
      <path data-view="back" data-shape="Calves" data-side="right" d="M1170,582 L1114,582 C1112,624 1120,664 1132,692 L1158,690 C1172,656 1176,618 1170,582 Z"><title>Calves</title></path>

      <!-- SIDE PROFILE VIEW -->
      <path data-view="side" data-shape="Middle chest" d="M294,170 C318,172 336,190 338,212 C338,228 322,238 300,238 C292,220 290,194 294,170 Z"><title>Middle chest</title></path>
      <path data-view="side" data-shape="Front delts" d="M268,162 C288,164 300,180 296,210 C284,218 272,214 268,162 Z"><title>Front delts</title></path>
      <path data-view="side" data-shape="Side delts" d="M238,160 C258,158 272,176 268,214 C252,220 238,214 238,160 Z"><title>Side delts</title></path>
      <path data-view="side" data-shape="Rear delts" d="M216,164 C232,162 242,178 238,210 C224,214 214,200 216,164 Z"><title>Rear delts</title></path>
      <path data-view="side" data-shape="Biceps" d="M246,218 C266,220 272,250 268,292 C256,298 246,284 246,218 Z"><title>Biceps</title></path>
      <path data-view="side" data-shape="Triceps" d="M220,214 C242,216 248,252 246,294 C234,300 222,286 218,252 Z"><title>Triceps</title></path>
      <path data-view="side" data-shape="Forearms" d="M234,294 C256,292 272,326 282,368 C272,378 256,374 248,354 C240,332 234,312 234,294 Z"><title>Forearms</title></path>
      <path data-view="side" data-shape="Lats" d="M270,224 L294,234 L288,284 L268,274 Z"><title>Lats</title></path>
      <path data-view="side" data-shape="Lower abs" d="M312,242 L334,246 C336,288 334,334 326,368 L310,362 Z"><title>Lower abs</title></path>
      <path data-view="side" data-shape="Obliques" d="M278,242 L310,246 L308,354 L276,342 Z"><title>Obliques</title></path>
      <path data-view="side" data-shape="Glutes" d="M224,358 C242,356 262,364 264,386 L262,434 C244,440 226,426 220,400 C216,382 218,366 224,358 Z"><title>Glutes</title></path>
      <path data-view="side" data-shape="Quadriceps" d="M284,386 L326,396 C336,448 330,512 312,554 L280,542 C278,494 278,434 284,386 Z"><title>Quadriceps</title></path>
      <path data-view="side" data-shape="Hamstrings" d="M236,440 L274,444 L268,546 L240,542 Z"><title>Hamstrings</title></path>
      <path data-view="side" data-shape="Calves" d="M228,576 L272,580 C272,622 262,662 250,690 L234,686 C224,650 222,610 228,576 Z"><title>Calves</title></path>
    </g>
  </g>
</svg>`;
