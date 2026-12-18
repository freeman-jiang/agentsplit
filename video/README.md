# From Chat to Ledger

The film uses the web components with a synthetic group. The clock in `film.tsx` sets each frame in seconds. The landing page keeps its own timer. The camera in `motion.ts` compensates for the larger layout size so that text stays sharp as each card turns.

`world.tsx` draws the dumpling, waves and particles. `shade.ts` renders the surface and wireframe from the same mesh. The scene needs no GPU or external assets.

The dinner costs $84. Each of the three people owes a $28 share. The payer gets $56 back. Each person paid one earlier bill of $66. Each owes $22 on each bill, so the earlier balances are zero.

## Render

1. Install the dependencies and build the app as described in [Building AgentSplit](../docs/BUILDING.md).
2. Check the film with `direnv exec . bun check --no-script -p video/tsconfig.json`.
3. Render the film to a file outside the checkout.

```sh
direnv exec . nix shell --inputs-from . nixpkgs#ffmpeg -c \
  timeout -k 10 900 bun video/render.ts /tmp/agentsplit-v2.mp4 0 32.5 24 2 \
  --workers 4 --master /tmp/agentsplit-v2-4k.mp4
```

The arguments after the output path are start time in seconds, duration in seconds, frames per second and capture scale. Scale 2 captures 3840 × 2160 pixels. FFmpeg encodes the same frames twice in H.264 without audio. It uses the full size for the master and a Lanczos filter for the 1920 × 1080 copy. Omit `--master` and its path to make only the smaller copy.

For a quick check, render individual frames. Supply a directory, the timestamps in seconds and the scale.

```sh
direnv exec . timeout 90 bun video/render.ts --stills /tmp/agentsplit-frames \
  2,3.47,5.7,6.46,9.98,10.96,13.55,16.25,18.5,20.91,22.86,26.9,29.86,32 2
```
