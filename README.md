# Husky Timecard

Track University of Washington study sessions by course and academic quarter. Search by code or title, add custom courses, clock in and out, or log time manually.

## Sign in and sync

Use the same email account on both devices. Confirm your email when you create the account. From **Cloud account**, use **Import browser data** to copy existing local courses and sessions into your account. The signed-out timecard stays separate in the browser. While signed in, the app keeps a local copy of your account data and queues offline changes until it can reconnect. Your quarter selection is specific to each browser.

Netlify Identity authenticates users. The timecard Function derives the storage key from the verified account, then reads and conditionally writes that account's data in Netlify Blobs. Use the same Netlify project and origin to preserve access to the existing guest data and account store.

## Course catalog

The search uses a snapshot of the official catalogs for [Seattle](https://www.washington.edu/students/crscat/), [Bothell](https://www.washington.edu/students/crscatb/), and [Tacoma](https://www.washington.edu/students/crscatt/). Check the UW time schedule for offerings in a specific quarter. To refresh the snapshot, run `python3 refresh-catalog.py` and commit the regenerated `catalog.json`.

## Build and test

With Node.js 22 or later, run:

```sh
npm ci
npm test
npm run build
python3 -m http.server 8000 --directory dist
```

The static preview supports guest mode. Identity sign-in requires Netlify's hosted runtime.

## Deploy to Netlify

Enable Identity on the existing project with email confirmation enabled. Authenticate the Netlify CLI, run `npm run build`, and create a test deploy to that project's ID:

```sh
netlify deploy --site YOUR_EXISTING_PROJECT_ID --no-build
```

Verify that the deployed timecard Function returns 401 for a signed-out request, and test sign-in and sync with the same account in two browser profiles. Use `--prod` to promote a verified build. Deploy both the configured `dist` directory and Function together. A static upload of `dist` alone omits the Function.
