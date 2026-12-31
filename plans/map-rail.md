# Match the map controls to the editing tools

[Issue #71](https://github.com/ekstremedia/turlink/issues/71) · 2026-12-31 · feat/map-rail · initial base 54b4bf6 · implemented

The GPX editor and saved trips share the same map controls. The right bar used to split at a fixed
height even when one column fitted. The browser test measured 100 px across on a 575 px high map.

1. Both sides now use the same surface, insets and vertical centre. The right bar fills 44 px rows
   with the visible buttons, so touch, satellite credits and camera reset can change the count.
2. Short maps leave space for playback, drawing tools and credits. The layer picker opens from the
   first button and stays inside the map. Narrow phones also need room for notes with both bars open.
3. Browser tests compare the two bars and cover resizing, the layer picker, touch and map messages.
   The change stays in TurLink's trip map styles, with no new kart3d release or native app work.

Check both themes on desktop, a short laptop and an emulated touch phone, including full screen.
Physical phones remain useful for checking safe areas and the browser's own controls.
