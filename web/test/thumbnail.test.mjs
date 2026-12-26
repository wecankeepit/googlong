// A brand mark is not a thumbnail.
import { strict as assert } from "node:assert";
import { usableThumbnail, youtubeId } from "../src/thumbnail.ts";

let failures = 0;
function t(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.message}`);
  }
}

t("the YouTube logo Serper sends instead of a still is not used as one", () => {
  // The exact value observed on a real card: a 32px product icon rendered at 96px.
  const r = {
    url: "https://www.youtube.com/watch?v=J8IWGwexK6M",
    thumbnail: "https://www.gstatic.com/images/branding/product/1x/youtube_32dp.png",
  };
  assert.equal(usableThumbnail(r), "https://i.ytimg.com/vi/J8IWGwexK6M/hqdefault.jpg");
});

t("a real thumbnail is left alone", () => {
  const r = { url: "https://vimeo.com/12345", thumbnail: "https://i.vimeocdn.com/video/9.jpg" };
  assert.equal(usableThumbnail(r), "https://i.vimeocdn.com/video/9.jpg");
});

t("no thumbnail on a YouTube url still gets the video's own still", () => {
  assert.equal(
    usableThumbnail({ url: "https://youtu.be/dQw4w9WgXcQ" }),
    "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg"
  );
});

t("a brand mark on a non-YouTube url leaves the card with no thumbnail", () => {
  // Better nothing than a logo: the space is meant for a frame of the thing itself.
  assert.equal(
    usableThumbnail({
      url: "https://vimeo.com/12345",
      thumbnail: "https://www.gstatic.com/images/branding/product/1x/youtube_32dp.png",
    }),
    null
  );
});

t("ids are read from watch, share, embed, shorts and live urls", () => {
  const cases = [
    ["https://www.youtube.com/watch?v=J8IWGwexK6M", "J8IWGwexK6M"],
    ["https://www.youtube.com/watch?v=J8IWGwexK6M&t=90s", "J8IWGwexK6M"],
    ["https://youtu.be/J8IWGwexK6M?t=90", "J8IWGwexK6M"],
    ["https://www.youtube.com/embed/J8IWGwexK6M", "J8IWGwexK6M"],
    ["https://www.youtube.com/shorts/J8IWGwexK6M", "J8IWGwexK6M"],
    ["https://www.youtube.com/live/J8IWGwexK6M", "J8IWGwexK6M"],
  ];
  for (const [url, id] of cases) assert.equal(youtubeId(url), id, url);
});

t("things that are not video ids are not read as ids", () => {
  // An eleven-character run is common in URLs; only the parameter positions count.
  assert.equal(youtubeId("https://example.org/watch?q=J8IWGwexK6M"), null);
  assert.equal(youtubeId("https://www.youtube.com/results?search_query=trump"), null);
  assert.equal(youtubeId(""), null);
});

t("nothing to work from is no thumbnail, not a broken image", () => {
  assert.equal(usableThumbnail({ url: "https://example.org/a" }), null);
  assert.equal(usableThumbnail({ url: "https://example.org/a", thumbnail: "  " }), null);
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
