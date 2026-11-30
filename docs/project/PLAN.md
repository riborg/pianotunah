# Plan

One line per item: `- [ ] P-N Title · done means: <how we know it is done>`.

## Now

## Next

- [ ] P-1 Check the square-law partial model against measured pianos (#38) · done means: manual: Jehle and Studion are resurveyed, the square law and TuneLab's table are compared for partials 3, 4 and 6, and the decision about partialFactor is written in issue #38
- [ ] P-2 Smooth measured inharmonicity before computing targets (#39) · done means: `grep -q "smoothed B" web/test/unit.test.mjs && docker run --rm -v "$PWD":/app -w /app/web node:26.13.1-alpine npm test && docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD/mac":/pkg -w /pkg swift:6.4 swift test`
- [ ] P-3 Unison drift: guide moving a clean unison onto the target (#20) · done means: manual: drift is measured on 15-20 keys, and issue #20 is either closed (drift well under the tolerance) or the hint exists in Swedish and English
## Later
