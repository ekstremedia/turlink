//! The addresses of the application and the guards and limits in front of each.
//!
//! `src/app.rs` registers three of these: [`pages`] (public and without a session), [`web`] (the site's session) and
//! [`api`] (the apps' bearer token). Those call the others. The ones that take a `mount` hold routes that are written
//! once and registered twice, under `/api` and under `/account`.

pub mod admin;
pub mod api;
pub mod channels;
pub mod community;
pub mod community_public;
pub mod favourites;
pub mod live;
pub mod mark;
pub mod pages;
pub mod public_api;
pub mod trips;
pub mod web;
