# Husky Timecard

Track University of Washington study sessions by course and academic quarter. Add your own courses, clock in and out, or log time manually. Sessions, quarters, courses, and any running timer are saved to the browser's local storage for the current site. Logged timer sessions count toward the date they started. The weekly chart shows logged time for the selected quarter, Monday through Sunday.

## Run locally

From the project directory, run this command and visit [localhost:8000](http://localhost:8000).

```sh
python3 -m http.server 8000 --directory .
```

## Deploy

Import this repository in Netlify and deploy from the main branch. The included configuration publishes the repository root without a build command. The project folder can be uploaded as a manual Netlify deployment.
