# Pixel art

For projects that draw or animate pixel art, in code or by hand. These are
defaults: where the project's own art guide says otherwise, it wins.

## Before drawing
- Fix these first: figure height in pixels, display scale, palette, light direction. Changing one later means redrawing everything.
- Silhouette first. If it can't be recognised at 1x in one flat colour, detail won't save it.
- Figures drawn in code hold up to about 48 px tall. Above that, tell the user that hand-made or generated art will look better.

## Drawing
- Whole pixels only: scale by whole numbers, nearest neighbour, no soft edges. Snap to the screen's pixels when moving.
- A few colours per material (light, base, shade, dark), from one shared palette. Variants change colours, not the outline.
- Fade small effects by shrinking and darkening them, not with transparency.

## Movement
- Few, strong poses. Hold the important one longer instead of adding frames.
- Walks: frame i and frame i + n/2 open equally far, with the other leg in front. The far leg is darker.
- Steps follow distance walked, not time, and stop when the walker is blocked, unless the project has chosen otherwise.
- Idle: not the whole body up and down at once. The chest leads and the head follows.
- Attacks: wind-up, strike, recovery. The wind-up changes the silhouette, so the player can see it coming.

## Checking
- Lay all frames side by side, at play size and enlarged, on light and dark ground, and look at them. Tests show that frames differ, not that they look right.
- Then look in the running game, in its real light. Stills don't show timing: ask the user to judge motion.
