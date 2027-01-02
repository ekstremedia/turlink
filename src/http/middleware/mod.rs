//! Application middleware, registered in `src/app.rs`.

mod account;
pub mod admin;
mod api_host;
pub mod browser;
mod dead_codes;
mod deleted_accounts;
mod handle_inertia_requests;
mod json_body;
mod mark_entry;
mod memory_throttle;
mod never_stored;
mod password_reset;
mod public_files;
mod rebuilding;
pub mod recent_sign_in;
mod registration;
mod shared_answer;
mod tile_cache;

pub use account::{account_only, account_session, account_speaks_json, guests_only};
pub use api_host::isolate_api_host;
pub use dead_codes::count_dead_codes;
pub use deleted_accounts::tell_deleted_accounts;
pub use handle_inertia_requests::HandleInertiaRequests;
pub(crate) use handle_inertia_requests::languages_of;
pub use json_body::json_body_only;
pub use mark_entry::hold_marks_entry;
pub use memory_throttle::MemoryThrottle;
pub use never_stored::keep_private;
pub use password_reset::{reset_by_email_offered, unremembered_reset_page, while_reset_by_email_is_offered};
pub use public_files::keep_public_files;
pub use rebuilding::wait_for_rebuild;
pub use registration::while_registration_is_open;
pub use shared_answer::drop_the_count;
pub use tile_cache::keep_tiles;
