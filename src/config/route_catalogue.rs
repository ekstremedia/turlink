//! Where the national trail import (`routes:sync`, docs/route-catalogue.md) keeps its download.

use laravel::config::Section;

/// The `ROUTE_CATALOGUE_*` settings.
#[derive(Debug, Clone, Section)]
pub struct RouteCatalogue {
    /// A private directory for the download while it is being read, made with mode 0700 if it is not there
    /// (an existing one keeps its mode). The file in it has no name (it is unlinked as it is made), so nothing is
    /// left behind however the command ends. A relative path starts at the application's base path. It needs room
    /// for the compressed archive.
    #[env("ROUTE_CATALOGUE_PATH", default = "storage/app/route-catalogue")]
    pub path: String,
}
