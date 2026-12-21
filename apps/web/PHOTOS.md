# Photo credits

The marketing pages use these photos from Unsplash, free to use under the
[Unsplash License](https://unsplash.com/license). They load from Unsplash's
image CDN (`images.unsplash.com`), as Unsplash asks. The licence doesn't
require a credit on the page, so the photographers are credited here.

| Where | Photo | Photographer | Place |
| --- | --- | --- | --- |
| Home | [Two colleagues with laptops](https://unsplash.com/photos/bD3DiLuuOPM) | [Ninthgrid](https://unsplash.com/@ninthgrid_) | Lagos |
| Personal | [Woman smiling at her phone](https://unsplash.com/photos/TRkyQgyb4c0) | [Ninthgrid](https://unsplash.com/@ninthgrid_) | Lagos |
| Business | [Two colleagues at a laptop](https://unsplash.com/photos/KljeL88lgkk) | [Ninthgrid](https://unsplash.com/@ninthgrid_) | Lagos |
| Agents | [Street market from above](https://unsplash.com/photos/IWMQ5P9HxYM) | [Fahd Aminu](https://unsplash.com/@fahd_) | Lagos |
| Developers | [Smiling man at a laptop](https://unsplash.com/photos/wT-xJyLHcNA) | [David Olubaji](https://unsplash.com/@blakdave) | Lekki, Lagos |

Pick photos without brand logos. To swap one, change `PHOTOS` in
`src/components/marketing/photo.tsx` and this table.

To serve a photo from the site itself, put it in `public/photos/` as
`team.jpg`, `phone.jpg`, `payroll.jpg`, `market.jpg` or `developer.jpg`. The page
uses the local file when it was there at build time (redeploy after adding one) and
Unsplash otherwise.
