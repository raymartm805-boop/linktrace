# LINKTRACE

LINKTRACE is a link-management workspace for creating redirect links and viewing consent-based activity.

## Features
- Create and manage redirect links
- Consent page before destination redirect
- Activity records limited to link ID and timestamp; no IP or GPS tracking

## Setup
1. `npm install`
2. Set `DASHBOARD_PASSWORD` and `SESSION_SECRET` environment variables.
3. `npm start`

Persistent database storage and secure session configuration are required for production deployment.
