# From Chat to Ledger

The film uses the web components with a synthetic group. The clock in `film.tsx` sets each frame in seconds. The landing page keeps its own timer. The camera in `motion.ts` compensates for the larger layout size so that text stays sharp as each card turns.

The separate 3D cut and its render instructions remain at commit `2b18ff0d` on this branch.

The dinner costs $84. Each of the three people owes a $28 share. The payer gets $56 back. Each person paid one earlier bill of $66. Each owes $22 on each bill, so the earlier balances are zero. The payment form validates Sam’s $28 repayment. The ledger then shows that only Alex owes $28.

## Render

1. Install the dependencies and build the app as described in [Building AgentSplit](../docs/BUILDING.md).
2. Check the film with `direnv exec . bun check --no-script -p video/tsconfig.json`.
3. Render the film to a file outside the checkout.

```sh
direnv exec . nix shell --inputs-from . nixpkgs#ffmpeg -c \
  timeout 600 bun video/render.ts /tmp/agentsplit-dumpling-time-v1.3.mp4 0 30 60 2 --workers 4
```

The arguments after the output path are start time in seconds, duration in seconds, frames per second and capture scale. Scale 2 captures 3840 × 2160 pixels. FFmpeg reduces each frame to 1920 × 1080 pixels before encoding the silent H.264 video.

For a quick check, render individual frames. Supply a directory, the timestamps in seconds and the scale.

```sh
direnv exec . timeout 90 bun video/render.ts --stills /tmp/agentsplit-frames 2.5,5.6,7.25,9.6,13.34,16.24,19.15,20.6,23.5,25.5,29.4 2
```
