// Runs once after the browser tests: drops the throwaway database that `start-app.sh` made for the account
// pages (`database.sh`), if it made one. The server may still hold connections to it; the drop does not wait.
// The marker names the very database that was made: the port in this process's environment is not necessarily
// the one the server was started with.
import { dropDatabase } from './database';

export default function globalTeardown() {
    dropDatabase();
}
