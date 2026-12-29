pub mod account_mail;
mod app;
pub mod community_mail;
pub mod config;
mod console;
pub mod features;
pub mod http;
pub mod jobs;
pub mod mail;
pub mod models;
pub mod routes;
pub mod rules;
pub mod support;
pub mod testing;

pub use app::configure;
