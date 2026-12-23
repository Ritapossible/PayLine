# Photo credits

The home, Personal and Business photos (`team.jpg`, `phone.jpg`, `payroll.jpg`)
are from Pexels, free to use under the [Pexels License](https://www.pexels.com/license/),
chosen for bright daylight and served from `public/photos/` (cropped to 2200 x 934).

The other two are from Unsplash, free to use under the
[Unsplash License](https://unsplash.com/license). They load from Unsplash's
image CDN (`images.unsplash.com`), as Unsplash asks. The licence doesn't
require a credit on the page, so the photographers are credited here.

| Where | Photo | Photographer | Place |
| --- | --- | --- | --- |
| Home | [A businesswoman smiling at her desk](https://www.pexels.com/photo/10375901/) (`team.jpg`) | Pexels | Office |
| Personal | [A woman on a phone call at home](https://www.pexels.com/photo/8279490/) (`phone.jpg`) | Pexels | Home |
| Business | [A business owner in his office](https://www.pexels.com/photo/10031264/) (`payroll.jpg`) | Pexels | Office |
| Agents | [Street market from above](https://unsplash.com/photos/IWMQ5P9HxYM) | [Fahd Aminu](https://unsplash.com/@fahd_) | Lagos |
| Developers | [Smiling man at a laptop](https://unsplash.com/photos/wT-xJyLHcNA) | [David Olubaji](https://unsplash.com/@blakdave) | Lekki, Lagos |

The account-type step (`/app/welcome`) uses three bright photos from Pexels,
free to use under the [Pexels License](https://www.pexels.com/license/), served
from `public/photos/`. The laptop logo in `welcome.jpg` was retouched out.

| Where | Photo | Photographer |
| --- | --- | --- |
| Welcome, before a choice (`welcome.jpg`) | [Confident female entrepreneur in a modern workspace](https://www.pexels.com/photo/34610771/) | [The Modern Girl Initiative](https://www.pexels.com/@the-modern-girl-initiative-2157218462/) |
| Welcome, business (`welcome-business.jpg`) | [Smiling woman making a business video call](https://www.pexels.com/photo/12911741/) | [Mizuno K](https://www.pexels.com/@mizunokozuki/) |
| Welcome, individual (`welcome-individual.jpg`) | [Woman using a smartphone and laptop, smiling](https://www.pexels.com/photo/7191950/) | [SHVETS production](https://www.pexels.com/@shvets-production/) |

Pick photos without brand logos. To swap one, change `PHOTOS` in
`src/components/marketing/photo.tsx` and this table.

To serve a photo from the site itself, put it in `public/photos/` as
`team.jpg`, `phone.jpg`, `payroll.jpg`, `market.jpg` or `developer.jpg`. The page
uses the local file when it was there at build time (redeploy after adding one) and
Unsplash otherwise.
