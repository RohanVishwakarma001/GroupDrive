# GroupDrive

A website where buyers of the same car form a group and dealers compete to give them a discount. Pilot city: Dehradun.

- `client/`: the website (React, TypeScript, Vite, Tailwind)
- `server/`: the API, live updates and background jobs (Node.js, Express, MongoDB)
- `plan.md`: launch checklist and deployment steps

You need Node.js 24 or later. Docker is not used.

## Setup

```
npm install
npm install --prefix server
npm install --prefix client
```

## Run

Use two terminals:

```
npm run dev --prefix server
npm run dev --prefix client
```

Open http://localhost:5173.

No settings are needed locally. The first start downloads MongoDB, creates a local database in `server/.data/`, and adds sample cars, dealers and accounts. All sample data is made up. To start again with fresh sample data, stop the server and delete `server/.data/`.

Locally, payments use a test page that moves no money. SMS codes appear on the login page, and emails are printed in the server's terminal.

## Log in locally

- **Buyer:** use any Indian mobile number at `/login`.
- **Owner:** `owner@test.local` at `/staff/login`
- **Dealers:** `dealer1@test.local`, `dealer2@test.local` and `dealer3@test.local` at `/staff/login`

The staff password is in `server/src/seed.ts`. To get a login code:

```
npm run code --prefix server -- owner@test.local
```

These accounts are only added to the local database, never when `MONGODB_URI` is set.

## Check

```
npm run lint
npm run format:check
npm run typecheck --prefix server
npm test --prefix server
npm run build --prefix client
```

`npm run format` tidies every file with Prettier, and `npm run lint:fix` fixes what ESLint can.

The root `package.json` holds only these two tools. It uses TypeScript 6 because ESLint's TypeScript plugin does not support version 7 yet. The website and API still use TypeScript 7.

## Settings

Copy `server/.env.example` to `server/.env` and `client/.env.example` to `client/.env` to change settings. In production the API refuses to start with test services or missing secrets.
