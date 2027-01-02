//! The log of what administrators change in `/admin`: who, what, which account and when, and the names
//! of the fields that changed. Never a value: no name, email address, password, token, note, coordinate
//! or sign-in link. The types of [`AdminAction::record`] keep it that way, since a field is named by a
//! string written in the code and not by one a request brought.

use laravel::db::{self, Json};
use laravel::model::{create, model};
use laravel::time::{Dates, Timestamp, ToSpan};

/// How many months a row is kept.
const KEPT_MONTHS: i64 = 12;

/// One change an administrator made.
#[model]
pub struct AdminAction {
    pub id: u64,
    /// The administrator. Not a foreign key: the row outlives the account.
    pub admin_id: u64,
    /// An [`Action`], as [`Action::as_str`] writes it.
    pub action: String,
    /// The account it was done to, when it was done to one. It may since be deleted.
    pub user_id: Option<u64>,
    /// The names of the fields that changed, such as `email`. Empty when the action says it all.
    pub fields: Json<Vec<String>>,
    pub created_at: Timestamp,
}

/// What an administrator can do to an account, or to the whole site.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Create,
    Update,
    Delete,
    Ban,
    Unban,
    SetPassword,
    SignOut,
    /// What is done to simulated Mark in DEV; the account is his.
    MarkSetup,
    MarkStart,
    MarkResume,
    MarkPause,
    MarkEnd,
    MarkStopSharing,
    MarkUnlock,
    MarkOpenBrowser,
    MarkSignOut,
    MarkRequest,
    /// A friend request that offered his walk live as well.
    MarkRequestLive,
    MarkAccept,
    MarkDecline,
    MarkCancel,
    /// The site's switches, done to no account.
    OpenRegistration,
    CloseRegistration,
    OpenContributions,
    CloseContributions,
    /// A decision on a submitted version or a report. Free text stays with that item.
    ReviewRoute,
    ApproveRoute,
    RejectRoute,
    RemoveRoute,
    ApprovePhoto,
    RejectPhoto,
    ApproveReport,
    RejectReport,
    ResolveReport,
}

impl Action {
    /// The word the log stores, and the end of the text key that names it on a page.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Create => "create",
            Self::Update => "update",
            Self::Delete => "delete",
            Self::Ban => "ban",
            Self::Unban => "unban",
            Self::SetPassword => "set_password",
            Self::SignOut => "sign_out",
            Self::MarkSetup => "mark_setup",
            Self::MarkStart => "mark_start",
            Self::MarkResume => "mark_resume",
            Self::MarkPause => "mark_pause",
            Self::MarkEnd => "mark_end",
            Self::MarkStopSharing => "mark_stop_sharing",
            Self::MarkUnlock => "mark_unlock",
            Self::MarkOpenBrowser => "mark_open_browser",
            Self::MarkSignOut => "mark_sign_out",
            Self::MarkRequest => "mark_request",
            Self::MarkRequestLive => "mark_request_live",
            Self::MarkAccept => "mark_accept",
            Self::MarkDecline => "mark_decline",
            Self::MarkCancel => "mark_cancel",
            Self::OpenRegistration => "open_registration",
            Self::CloseRegistration => "close_registration",
            Self::OpenContributions => "open_contributions",
            Self::CloseContributions => "close_contributions",
            Self::ReviewRoute => "review_route",
            Self::ApproveRoute => "approve_route",
            Self::RejectRoute => "reject_route",
            Self::RemoveRoute => "remove_route",
            Self::ApprovePhoto => "approve_photo",
            Self::RejectPhoto => "reject_photo",
            Self::ApproveReport => "approve_report",
            Self::RejectReport => "reject_report",
            Self::ResolveReport => "resolve_report",
        }
    }
}

impl AdminAction {
    /// Writes one row. Call it inside the `db::transaction` that makes the change, so that neither is kept
    /// without the other.
    pub async fn record(
        admin_id: u64,
        action: Action,
        user_id: Option<u64>,
        fields: &[&'static str],
    ) -> laravel::Result<()> {
        Self::write(admin_id, action, user_id, fields).await?;
        Ok(())
    }

    /// One log row per moderated photo, including repeated owners in the same decision.
    pub(crate) async fn record_photos(
        admin: u64,
        action: Action,
        owners: impl Iterator<Item = i64>,
    ) -> laravel::Result<()> {
        let users = serde_json::json!(owners.collect::<Vec<_>>());
        let action = action.as_str();
        let admin = admin as i64;
        db::query!(
            "INSERT INTO admin_actions(admin_id,action,user_id,fields,created_at)
                    SELECT {admin},{action},value::bigint,'[]'::jsonb,now()
                    FROM jsonb_array_elements_text({users}::jsonb)"
        )
        .statement()
        .await?;
        Ok(())
    }

    /// Link what was decided on in the decision's transaction, without copying any of it into the log: a version, a
    /// suggestion, or for an approved suggestion both.
    pub(crate) async fn record_route(
        admin_id: u64,
        action: Action,
        user_id: Option<u64>,
        version: Option<i64>,
        suggestion: Option<i64>,
    ) -> laravel::Result<()> {
        let id = Self::write(admin_id, action, user_id, &[]).await?.id;
        db::query!(
            "INSERT INTO route_review_actions (action_id, version_id, suggestion_id)
             VALUES ({id}, {version}, {suggestion})"
        )
        .statement()
        .await?;
        Ok(())
    }

    async fn write(
        admin_id: u64,
        action: Action,
        user_id: Option<u64>,
        fields: &[&'static str],
    ) -> laravel::Result<Self> {
        create!(AdminAction {
            admin_id,
            action: action.as_str(),
            user_id,
            fields: Json(fields.iter().map(|field| (*field).to_owned()).collect::<Vec<_>>()),
        })
        .await
    }

    /// Removes the rows older than twelve months (`support::retention`). The index on `created_at` serves it.
    pub async fn forget_old() -> laravel::Result<()> {
        let oldest = laravel::now().minus(KEPT_MONTHS.months()).timestamp();
        AdminAction::query()
            .filter(AdminAction::created_at.lt(oldest))
            .delete()
            .await?;

        Ok(())
    }
}
