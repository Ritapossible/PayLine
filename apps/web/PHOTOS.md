# Photo credits

Three photos were made for PayLine with Higgsfield (Seedream 5.5 model) on
the team's own account, under Higgsfield's terms of service, so they don't
appear on other sites. They are served from `public/photos/`. The people in
them are generated, not real customers.

The other two are from Unsplash, free to use under the
[Unsplash License](https://unsplash.com/license). They load from Unsplash's
image CDN (`images.unsplash.com`), as Unsplash asks. The licence doesn't
require a credit on the page, so the photographers are credited here.

| Where | Photo | Photographer | Place |
| --- | --- | --- | --- |
| Home | A business owner at her laptop, payslip and tea on the desk (`team.jpg`) | Generated with Higgsfield | Lagos office |
| Personal | A young man reading a bank alert, his mother beside him (`phone.jpg`) | Generated with Higgsfield | Ibadan home |
| Business | A bakery manager handing a baker a payslip (`payroll.jpg`) | Generated with Higgsfield | Lagos bakery |
| Agents | [Street market from above](https://unsplash.com/photos/IWMQ5P9HxYM) | [Fahd Aminu](https://unsplash.com/@fahd_) | Lagos |
| Developers | [Smiling man at a laptop](https://unsplash.com/photos/wT-xJyLHcNA) | [David Olubaji](https://unsplash.com/@blakdave) | Lekki, Lagos |

Pick photos without brand logos. To swap one, change `PHOTOS` in
`src/components/marketing/photo.tsx` and this table.

To serve a photo from the site itself, put it in `public/photos/` as
`team.jpg`, `phone.jpg`, `payroll.jpg`, `market.jpg` or `developer.jpg`. The page
uses the local file when it was there at build time (redeploy after adding one) and
Unsplash otherwise.
