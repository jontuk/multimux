import { fitWithin } from "../files/rasterize";

test("fitWithin keeps small images, scales the long side to max, handles 0 sizes", () => {
  expect(fitWithin(300, 200, 4096)).toEqual({ width: 300, height: 200 });
  expect(fitWithin(8192, 4096, 4096)).toEqual({ width: 4096, height: 2048 });
  expect(fitWithin(1000, 5000, 1000)).toEqual({ width: 200, height: 1000 });
  expect(fitWithin(5000, 1, 100)).toEqual({ width: 100, height: 1 });
  expect(fitWithin(0, 0, 4096)).toEqual({ width: 1024, height: 1024 });
  expect(fitWithin(0, 50, 4096)).toEqual({ width: 1024, height: 1024 });
  expect(fitWithin(0, 0, 512)).toEqual({ width: 512, height: 512 });
});
