// The questions about the link of a route followed on `/kart` (`share-watch.ts`), as the chunk that is fetched when the
// follow starts. The page of a code loads them with itself, and a module imported both ways needs the bundler's
// namespace helper: one more file on that page, and one more preload in its document.
export { watchShare } from './share-watch';
