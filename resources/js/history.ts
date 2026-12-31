// Inertia must only see Back when it leaves the current page. A map panel can consume it first.
export const pageBack: { consume?: (event: PopStateEvent) => void; hash?: (event: HashChangeEvent) => void } = {};
