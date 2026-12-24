
# JOYN – Backend

## About JOYN

JOYN is a web-based business management application designed to help businesses manage their daily business operations through a single platform.

The application provides different modules to manage business activities, transactions, inventory and business information.

## Repository Overview

This repository contains the backend code of the JOYN Web Application.

The backend is responsible for handling API requests, processing business logic, managing application data and communicating with the database.

It provides REST APIs that connect the frontend application with backend services and database operations.

## Technology Stack

The backend application is developed using:

- Node.js
- TypeScript
- Fastify
- PostgreSQL
- Redis
- REST API

## Prerequisites

Before starting backend development, make sure you have the following installed or configured:

- Git
- Node.js
- npm (Node Package Manager)
- Visual Studio Code
- Access to the required PostgreSQL database
- Redis service, if required by the application environment

## Getting Started

### 1. Clone the Repository

Clone the project using Git:

```bash
git clone https://github.com/JoynOnline/api_joyn_web.git
```
### 2. Open the Project Folder

```bash
cd <project-folder>
```

### 3. Open in Visual Studio Code

```bash
code .
```

### 4. Install Dependencies

Install the required project dependencies:

```bash
npm install
```

### 5. Environment Configuration

Create a `.env` file in the project root directory and configure the required environment variables.

These may include:

- Server configuration
- Database connection details
- Redis configuration
- Authentication settings
- Other required service credentials

**Important:** Never commit or share `.env` files containing passwords, API keys or other sensitive credentials.

## Running the Backend

Starts the backend server in development mode, using the script configured in `package.json`.


### Start Development Server

```bash
npm run dev
```

## Git Workflow

Follow the steps below to maintain a consistent development workflow across the JOYN team.

| Step | Stage | Command / Action (Purpose) | Expected Result |
|---|---|---|---|
| 1 | Check Remote | `git remote -v` (Checks which GitHub repository is connected) | The company's original repository appears as `origin`. |
| 2 | Fetch Latest Branches | `git fetch origin` (Fetches the latest branch information from GitHub) | Local remote-tracking references are updated. |
| 3 | Check Status | `git status` (Checks the current branch and local changes) | You can see the active branch and working-tree status. |
| 4 | Switch to UAT | `git switch UAT` (Moves to the UAT branch) | The active branch is UAT. |
| 5 | Update UAT | `git pull origin UAT` (Gets the latest code from the company repository) | Your local UAT branch is up to date. |
| 6 | Create a Work Branch | `git switch -c bugfix/issue-name` (Creates a separate bug-fix branch from UAT) | You are working on your own branch; UAT remains unchanged. |
| 7 | Make Code Changes | Make the required code changes in VS Code (Implements the assigned bug fix or feature) | The required project files are updated locally. |
| 8 | Review Changed Files | `git status` (Checks which files were changed) | Confirm that only the intended files are listed. |
| 9 | Test Changes | Run relevant local checks / test the feature (Verifies that the change works) | The change is ready to be staged. |
| 10 | Stage Changes | `git add <file-name>` or `git add .` (Stages selected files or all intended changes) | The intended changes are staged. |
| 11 | Commit Changes | `git commit -m "Describe your change"` (Saves staged changes with a clear message) | A new commit is created locally. |
| 12 | Push Branch | `git push -u origin bugfix/issue-name` (Uploads your branch and sets its tracking connection) | Your work branch appears in the company GitHub repository. |
| 13 | Create Pull Request | GitHub → Pull Requests → New Pull Request (Base: UAT, Compare: bugfix/issue-name; add a title and description) | A Pull Request is created for code review. |
| 14 | Update an Existing PR | `git add <file-name>` → `git commit -m "Follow-up fix"` → `git push` (Sends additional fixes to the same PR) | The existing open PR is updated automatically. |
| 15 | After PR is Merged | `git switch UAT` → `git pull origin UAT` (Updates your local UAT branch with the merged code) | Your local UAT branch contains the merged changes. |




