/**
 * Types TypeScript du schéma public de la base, GÉNÉRÉS par la CLI Supabase :
 * ne pas modifier à la main.
 *
 * Régénérer après chaque migration (base locale démarrée) :
 *   pnpm exec supabase gen types typescript --schema public > apps/web/src/server/supabase/database.types.ts
 * puis reformater avec Prettier et remettre cet en-tête.
 */
/* eslint-disable @typescript-eslint/consistent-type-definitions, @typescript-eslint/consistent-indexed-object-style, @typescript-eslint/no-redundant-type-constituents -- fichier généré : règles de style seulement, aucune règle de sécurité désactivée. */

export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

export type Database = {
  public: {
    Tables: {
      calendar_recipients: {
        Row: {
          calendar_id: string;
          created_at: string;
          owner_id: string;
          recipient_id: string;
          sealed_title: string;
          title_signature: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          calendar_id: string;
          created_at?: string;
          owner_id: string;
          recipient_id: string;
          sealed_title: string;
          title_signature: string;
          updated_at?: string;
        };
        Update: {
          calendar_id?: string;
          created_at?: string;
          owner_id?: string;
          recipient_id?: string;
          sealed_title?: string;
          title_signature?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'calendar_recipients_calendar_id_owner_id_fkey';
            columns: ['calendar_id', 'owner_id'];
            isOneToOne: false;
            referencedRelation: 'calendars';
            referencedColumns: ['id', 'owner_id'];
          },
          {
            foreignKeyName: 'calendar_recipients_owner_id_recipient_id_fkey';
            columns: ['owner_id', 'recipient_id'];
            isOneToOne: false;
            referencedRelation: 'contacts';
            referencedColumns: ['owner_id', 'contact_id'];
          },
        ];
      };
      calendars: {
        Row: {
          created_at: string;
          deleted_at: string | null;
          id: string;
          owner_id: string;
          owner_sealed_title: string;
          owner_title_signature: string;
          title_revision: number;
          updated_at: string;
          visibility: Database['public']['Enums']['calendar_visibility'];
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          deleted_at?: string | null;
          id?: string;
          owner_id: string;
          owner_sealed_title: string;
          owner_title_signature: string;
          title_revision?: number;
          updated_at?: string;
          visibility?: Database['public']['Enums']['calendar_visibility'];
        };
        Update: {
          created_at?: string;
          deleted_at?: string | null;
          id?: string;
          owner_id?: string;
          owner_sealed_title?: string;
          owner_title_signature?: string;
          title_revision?: number;
          updated_at?: string;
          visibility?: Database['public']['Enums']['calendar_visibility'];
        };
        Relationships: [
          {
            foreignKeyName: 'calendars_owner_id_fkey';
            columns: ['owner_id'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['user_id'];
          },
        ];
      };
      contact_invitations: {
        Row: {
          created_at: string;
          expires_at: string;
          id: string;
          invitee_id: string;
          inviter_id: string;
          responded_at: string | null;
          status: Database['public']['Enums']['contact_invitation_status'];
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          expires_at: string;
          id?: string;
          invitee_id: string;
          inviter_id: string;
          responded_at?: string | null;
          status?: Database['public']['Enums']['contact_invitation_status'];
        };
        Update: {
          created_at?: string;
          expires_at?: string;
          id?: string;
          invitee_id?: string;
          inviter_id?: string;
          responded_at?: string | null;
          status?: Database['public']['Enums']['contact_invitation_status'];
        };
        Relationships: [
          {
            foreignKeyName: 'contact_invitations_invitee_id_fkey';
            columns: ['invitee_id'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['user_id'];
          },
          {
            foreignKeyName: 'contact_invitations_inviter_id_fkey';
            columns: ['inviter_id'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['user_id'];
          },
        ];
      };
      contacts: {
        Row: {
          contact_id: string;
          created_at: string;
          owner_id: string;
          verification_signature: string | null;
          verified_at: string | null;
          verified_key_id: string | null;
        };
        ComputedFields: never;
        Insert: {
          contact_id: string;
          created_at?: string;
          owner_id: string;
          verification_signature?: string | null;
          verified_at?: string | null;
          verified_key_id?: string | null;
        };
        Update: {
          contact_id?: string;
          created_at?: string;
          owner_id?: string;
          verification_signature?: string | null;
          verified_at?: string | null;
          verified_key_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: 'contacts_contact_id_fkey';
            columns: ['contact_id'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['user_id'];
          },
          {
            foreignKeyName: 'contacts_contact_id_owner_id_fkey';
            columns: ['contact_id', 'owner_id'];
            isOneToOne: false;
            referencedRelation: 'contacts';
            referencedColumns: ['owner_id', 'contact_id'];
          },
          {
            foreignKeyName: 'contacts_contact_id_verified_key_id_fkey';
            columns: ['contact_id', 'verified_key_id'];
            isOneToOne: false;
            referencedRelation: 'user_keys';
            referencedColumns: ['user_id', 'id'];
          },
          {
            foreignKeyName: 'contacts_owner_id_fkey';
            columns: ['owner_id'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['user_id'];
          },
        ];
      };
      device_transfers: {
        Row: {
          created_at: string;
          delivered_at: string | null;
          envelope: string | null;
          expires_at: string;
          id: string;
          joined_at: string | null;
          sealed_at: string | null;
          source_device_id: string | null;
          source_public_key: string | null;
          target_device_id: string;
          target_public_key: string;
          updated_at: string;
          user_id: string;
          user_key_id: string | null;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          delivered_at?: string | null;
          envelope?: string | null;
          expires_at: string;
          id?: string;
          joined_at?: string | null;
          sealed_at?: string | null;
          source_device_id?: string | null;
          source_public_key?: string | null;
          target_device_id: string;
          target_public_key: string;
          updated_at?: string;
          user_id: string;
          user_key_id?: string | null;
        };
        Update: {
          created_at?: string;
          delivered_at?: string | null;
          envelope?: string | null;
          expires_at?: string;
          id?: string;
          joined_at?: string | null;
          sealed_at?: string | null;
          source_device_id?: string | null;
          source_public_key?: string | null;
          target_device_id?: string;
          target_public_key?: string;
          updated_at?: string;
          user_id?: string;
          user_key_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: 'device_transfers_user_id_source_device_id_fkey';
            columns: ['user_id', 'source_device_id'];
            isOneToOne: false;
            referencedRelation: 'devices';
            referencedColumns: ['user_id', 'id'];
          },
          {
            foreignKeyName: 'device_transfers_user_id_target_device_id_fkey';
            columns: ['user_id', 'target_device_id'];
            isOneToOne: false;
            referencedRelation: 'devices';
            referencedColumns: ['user_id', 'id'];
          },
          {
            foreignKeyName: 'device_transfers_user_id_user_key_id_fkey';
            columns: ['user_id', 'user_key_id'];
            isOneToOne: false;
            referencedRelation: 'user_keys';
            referencedColumns: ['user_id', 'id'];
          },
        ];
      };
      devices: {
        Row: {
          created_at: string;
          id: string;
          last_seen_at: string;
          name: string;
          platform: Database['public']['Enums']['device_platform'];
          push_token: string | null;
          revoked_at: string | null;
          session_id: string | null;
          updated_at: string;
          user_id: string;
          verified_at: string | null;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          id?: string;
          last_seen_at?: string;
          name: string;
          platform: Database['public']['Enums']['device_platform'];
          push_token?: string | null;
          revoked_at?: string | null;
          session_id?: string | null;
          updated_at?: string;
          user_id: string;
          verified_at?: string | null;
        };
        Update: {
          created_at?: string;
          id?: string;
          last_seen_at?: string;
          name?: string;
          platform?: Database['public']['Enums']['device_platform'];
          push_token?: string | null;
          revoked_at?: string | null;
          session_id?: string | null;
          updated_at?: string;
          user_id?: string;
          verified_at?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: 'devices_user_id_fkey';
            columns: ['user_id'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['user_id'];
          },
        ];
      };
      item_keys: {
        Row: {
          created_at: string;
          item_id: string;
          item_revision: number;
          recipient_id: string;
          signature: string;
          wrapped_key: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          item_id: string;
          item_revision: number;
          recipient_id: string;
          signature: string;
          wrapped_key: string;
        };
        Update: {
          created_at?: string;
          item_id?: string;
          item_revision?: number;
          recipient_id?: string;
          signature?: string;
          wrapped_key?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'item_keys_item_id_item_revision_fkey';
            columns: ['item_id', 'item_revision'];
            isOneToOne: false;
            referencedRelation: 'items';
            referencedColumns: ['id', 'revision'];
          },
          {
            foreignKeyName: 'item_keys_recipient_id_fkey';
            columns: ['recipient_id'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['user_id'];
          },
        ];
      };
      item_reactions: {
        Row: {
          author_id: string;
          author_signature: string;
          created_at: string;
          item_id: string;
          revision: number;
          sealed_for_author: string | null;
          sealed_for_sender: string | null;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          author_id: string;
          author_signature: string;
          created_at?: string;
          item_id: string;
          revision?: number;
          sealed_for_author?: string | null;
          sealed_for_sender?: string | null;
          updated_at?: string;
        };
        Update: {
          author_id?: string;
          author_signature?: string;
          created_at?: string;
          item_id?: string;
          revision?: number;
          sealed_for_author?: string | null;
          sealed_for_sender?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'item_reactions_author_id_fkey';
            columns: ['author_id'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['user_id'];
          },
          {
            foreignKeyName: 'item_reactions_item_id_fkey';
            columns: ['item_id'];
            isOneToOne: false;
            referencedRelation: 'items';
            referencedColumns: ['id'];
          },
        ];
      };
      item_views: {
        Row: {
          item_id: string;
          viewer_id: string;
        };
        ComputedFields: never;
        Insert: {
          item_id: string;
          viewer_id: string;
        };
        Update: {
          item_id?: string;
          viewer_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'item_views_item_id_fkey';
            columns: ['item_id'];
            isOneToOne: false;
            referencedRelation: 'items';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'item_views_viewer_id_fkey';
            columns: ['viewer_id'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['user_id'];
          },
        ];
      };
      items: {
        Row: {
          audience_type: Database['public']['Enums']['audience_type'];
          calendar_id: string;
          created_at: string;
          first_delivered_at: string | null;
          id: string;
          media_type: Database['public']['Enums']['media_type'];
          photo_hash: string;
          photo_size: number;
          reveal_local: string;
          revision: number;
          sender_id: string;
          status: Database['public']['Enums']['item_status'];
          thumbnail_hash: string;
          thumbnail_size: number;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          audience_type?: Database['public']['Enums']['audience_type'];
          calendar_id: string;
          created_at?: string;
          first_delivered_at?: string | null;
          id?: string;
          media_type: Database['public']['Enums']['media_type'];
          photo_hash: string;
          photo_size: number;
          reveal_local: string;
          revision?: number;
          sender_id: string;
          status?: Database['public']['Enums']['item_status'];
          thumbnail_hash: string;
          thumbnail_size: number;
          updated_at?: string;
        };
        Update: {
          audience_type?: Database['public']['Enums']['audience_type'];
          calendar_id?: string;
          created_at?: string;
          first_delivered_at?: string | null;
          id?: string;
          media_type?: Database['public']['Enums']['media_type'];
          photo_hash?: string;
          photo_size?: number;
          reveal_local?: string;
          revision?: number;
          sender_id?: string;
          status?: Database['public']['Enums']['item_status'];
          thumbnail_hash?: string;
          thumbnail_size?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'items_calendar_id_sender_id_fkey';
            columns: ['calendar_id', 'sender_id'];
            isOneToOne: false;
            referencedRelation: 'calendars';
            referencedColumns: ['id', 'owner_id'];
          },
        ];
      };
      profiles: {
        Row: {
          account_type: Database['public']['Enums']['account_type'];
          created_at: string;
          key_bootstrap_opened_at: string;
          key_bootstrap_session_id: string | null;
          notify_by_email: boolean;
          pseudo: string | null;
          timezone: string;
          timezone_effective_at: string | null;
          timezone_pending: string | null;
          timezone_requested_at: string | null;
          updated_at: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          account_type?: Database['public']['Enums']['account_type'];
          created_at?: string;
          key_bootstrap_opened_at?: string;
          key_bootstrap_session_id?: string | null;
          notify_by_email?: boolean;
          pseudo?: string | null;
          timezone: string;
          timezone_effective_at?: string | null;
          timezone_pending?: string | null;
          timezone_requested_at?: string | null;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          account_type?: Database['public']['Enums']['account_type'];
          created_at?: string;
          key_bootstrap_opened_at?: string;
          key_bootstrap_session_id?: string | null;
          notify_by_email?: boolean;
          pseudo?: string | null;
          timezone?: string;
          timezone_effective_at?: string | null;
          timezone_pending?: string | null;
          timezone_requested_at?: string | null;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [];
      };
      user_key_backups: {
        Row: {
          created_at: string;
          encrypted_private_key_backup: string;
          kdf_params: NonNullable<Json>;
          updated_at: string;
          user_key_id: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          encrypted_private_key_backup: string;
          kdf_params: NonNullable<Json>;
          updated_at?: string;
          user_key_id: string;
        };
        Update: {
          created_at?: string;
          encrypted_private_key_backup?: string;
          kdf_params?: NonNullable<Json>;
          updated_at?: string;
          user_key_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'user_key_backups_user_key_id_fkey';
            columns: ['user_key_id'];
            isOneToOne: true;
            referencedRelation: 'user_keys';
            referencedColumns: ['id'];
          },
        ];
      };
      user_key_passkey_backups: {
        Row: {
          created_at: string;
          credential_id: string;
          envelope: string;
          id: string;
          last_used_at: string | null;
          updated_at: string;
          user_id: string;
          user_key_id: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          credential_id: string;
          envelope: string;
          id?: string;
          last_used_at?: string | null;
          updated_at?: string;
          user_id: string;
          user_key_id: string;
        };
        Update: {
          created_at?: string;
          credential_id?: string;
          envelope?: string;
          id?: string;
          last_used_at?: string | null;
          updated_at?: string;
          user_id?: string;
          user_key_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'user_key_passkey_backups_user_id_user_key_id_fkey';
            columns: ['user_id', 'user_key_id'];
            isOneToOne: false;
            referencedRelation: 'user_keys';
            referencedColumns: ['user_id', 'id'];
          },
        ];
      };
      user_keys: {
        Row: {
          created_at: string;
          enc_public_key: string;
          id: string;
          published_by_device_id: string | null;
          sign_public_key: string;
          superseded_at: string | null;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          enc_public_key: string;
          id?: string;
          published_by_device_id?: string | null;
          sign_public_key: string;
          superseded_at?: string | null;
          user_id: string;
        };
        Update: {
          created_at?: string;
          enc_public_key?: string;
          id?: string;
          published_by_device_id?: string | null;
          sign_public_key?: string;
          superseded_at?: string | null;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'user_keys_published_by_device_id_fkey';
            columns: ['published_by_device_id'];
            isOneToOne: false;
            referencedRelation: 'devices';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'user_keys_user_id_fkey';
            columns: ['user_id'];
            isOneToOne: false;
            referencedRelation: 'profiles';
            referencedColumns: ['user_id'];
          },
        ];
      };
    };
    Views: {
      contact_profiles: {
        Row: {
          pseudo: string | null;
          user_id: string | null;
        };
        ComputedFields: never;
        Relationships: [];
      };
    };
    Functions: {
      accept_contact_invitation: {
        Args: { p_invitation_id: string; p_session_id: string; p_user_id: string };
        Returns: string;
      };
      active_key_backup_exists: { Args: { p_user_id: string }; Returns: boolean };
      add_calendar_recipient: {
        Args: {
          p_calendar_id: string;
          p_recipient_id: string;
          p_sealed_title: string;
          p_session_id: string;
          p_title_revision: number;
          p_title_signature: string;
          p_user_id: string;
        };
        Returns: boolean;
      };
      add_item_keys: {
        Args: {
          p_calendar_id: string;
          p_item_ids: string[];
          p_item_revisions: number[];
          p_recipient_id: string;
          p_session_id: string;
          p_signatures: string[];
          p_user_id: string;
          p_wrapped_keys: string[];
        };
        Returns: number;
      };
      auth_attempt_retry_after: {
        Args: { p_action: string; p_subject_hash: string; p_subject_kind: string };
        Returns: string;
      };
      authorize_item_delivery: {
        Args: { p_item_id: string; p_part: string; p_session_id: string; p_user_id: string };
        Returns: string;
      };
      calendar_item_slots: {
        Args: { p_calendar_id: string };
        Returns: {
          is_open: boolean;
          item_id: string;
          media_type: Database['public']['Enums']['media_type'];
          reveal_local: string;
        }[];
      };
      cancel_device_transfer: {
        Args: { p_session_id: string; p_transfer_id: string; p_user_id: string };
        Returns: boolean;
      };
      claim_due_invitation_emails: {
        Args: { p_limit: number };
        Returns: {
          email: string;
          recipient_id: string;
        }[];
      };
      claim_due_notifications: {
        Args: { p_channel: Database['public']['Enums']['notification_channel']; p_limit: number };
        Returns: {
          email: string;
          recipient_id: string;
        }[];
      };
      claim_security_alerts: { Args: { p_categories: string[] }; Returns: string[] };
      claim_totp_code: { Args: { p_code_hash: string; p_user_id: string }; Returns: boolean };
      clear_auth_attempts: {
        Args: { p_action: string; p_subject_hash: string; p_subject_kind: string };
        Returns: undefined;
      };
      consume_auth_attempt: {
        Args: { p_action: string; p_subject_hash: string; p_subject_kind: string };
        Returns: {
          allowed: boolean;
          locked_until: string;
        }[];
      };
      consume_device_challenge: {
        Args: { p_challenge: string; p_session_id: string; p_user_id: string };
        Returns: boolean;
      };
      consume_mfa_recovery_code: {
        Args: { p_code_hash: string; p_user_id: string };
        Returns: string;
      };
      create_calendar: {
        Args: {
          p_calendar_id: string;
          p_owner_sealed_title: string;
          p_owner_title_signature: string;
          p_session_id: string;
          p_user_id: string;
        };
        Returns: undefined;
      };
      create_item: {
        Args: {
          p_calendar_id: string;
          p_item_id: string;
          p_key_recipient_ids: string[];
          p_key_signatures: string[];
          p_media_type: string;
          p_photo_hash: string;
          p_photo_size: number;
          p_reveal_local: string;
          p_session_id: string;
          p_thumbnail_hash: string;
          p_thumbnail_size: number;
          p_user_id: string;
          p_wrapped_keys: string[];
        };
        Returns: undefined;
      };
      decline_contact_invitation: {
        Args: { p_invitation_id: string; p_session_id: string; p_user_id: string };
        Returns: undefined;
      };
      delete_calendar: {
        Args: { p_calendar_id: string; p_session_id: string; p_user_id: string };
        Returns: boolean;
      };
      delete_item: {
        Args: { p_item_id: string; p_session_id: string; p_user_id: string };
        Returns: number;
      };
      delete_item_reaction: {
        Args: {
          p_author_signature: string;
          p_item_id: string;
          p_revision: number;
          p_session_id: string;
          p_user_id: string;
        };
        Returns: undefined;
      };
      delete_own_account: { Args: Record<PropertyKey, never>; Returns: string };
      deliver_device_transfer: {
        Args: { p_session_id: string; p_transfer_id: string; p_user_id: string };
        Returns: {
          envelope: string;
          user_key_id: string;
        }[];
      };
      deliver_key_backup: {
        Args: { p_session_id: string; p_user_id: string };
        Returns: {
          encrypted_private_key_backup: string;
          kdf_params: Json;
          user_key_id: string;
        }[];
      };
      deliver_passkey_backup: {
        Args: { p_credential_id: string; p_session_id: string; p_user_id: string };
        Returns: {
          envelope: string;
          user_key_id: string;
        }[];
      };
      forget_push_endpoint: { Args: { p_endpoint: string }; Returns: undefined };
      issue_device_challenge: {
        Args: { p_challenge: string; p_session_id: string; p_user_id: string };
        Returns: undefined;
      };
      join_device_transfer: {
        Args: {
          p_session_id: string;
          p_source_public_key: string;
          p_target_public_key: string;
          p_transfer_id: string;
          p_user_id: string;
        };
        Returns: {
          expires_at: string;
          target_device_created_at: string;
          target_device_name: string;
          target_device_platform: Database['public']['Enums']['device_platform'];
        }[];
      };
      list_orphan_media: {
        Args: { p_limit: number };
        Returns: {
          name: string;
        }[];
      };
      list_passkey_backups: {
        Args: { p_session_id: string; p_user_id: string };
        Returns: {
          created_at: string;
          credential_id: string;
          for_active_key_set: boolean;
          last_used_at: string;
        }[];
      };
      mark_device_verified: {
        Args: { p_session_id: string; p_user_id: string };
        Returns: undefined;
      };
      mark_item_uploaded: {
        Args: { p_item_id: string; p_revision: number; p_session_id: string; p_user_id: string };
        Returns: boolean;
      };
      mark_items_seen: {
        Args: { p_item_ids: string[]; p_session_id: string; p_user_id: string };
        Returns: undefined;
      };
      poll_device_transfer: {
        Args: { p_session_id: string; p_transfer_id: string; p_user_id: string };
        Returns: {
          delivered: boolean;
          expires_at: string;
          sealed: boolean;
          source_public_key: string;
        }[];
      };
      push_endpoints_for: {
        Args: { p_user_ids: string[] };
        Returns: {
          endpoint: string;
          user_id: string;
        }[];
      };
      read_security_signals: {
        Args: Record<PropertyKey, never>;
        Returns: {
          access_refused_count: number;
          delivered_bytes_24h: number;
          download_heavy_count: number;
          download_locked_count: number;
          max_account_delivered_bytes_24h: number;
          sign_in_failed_count: number;
          sign_in_locked_count: number;
          sign_in_throttled_count: number;
        }[];
      };
      received_status: {
        Args: Record<PropertyKey, never>;
        Returns: {
          next_reveal_in_seconds: number;
          open_item_count: number;
          ready_item_count: number;
          unseen_calendar_ids: string[];
        }[];
      };
      received_unseen_calendars: {
        Args: Record<PropertyKey, never>;
        Returns: {
          calendar_id: string;
        }[];
      };
      record_auth_attempt: {
        Args: { p_action: string; p_subject_hash: string; p_subject_kind: string };
        Returns: string;
      };
      record_auth_event: {
        Args: { p_action: string; p_actor_id: string; p_ip_hash?: string; p_target_id: string };
        Returns: string;
      };
      record_session_reauthentication: {
        Args: { p_proof_session_id: string; p_session_id: string; p_user_id: string };
        Returns: boolean;
      };
      register_mfa_enrollment: {
        Args: { p_code_hashes: string[]; p_factor_id: string; p_user_id: string };
        Returns: undefined;
      };
      register_passkey_backup: {
        Args: {
          p_credential_id: string;
          p_envelope: string;
          p_session_id: string;
          p_user_id: string;
          p_user_key_id: string;
        };
        Returns: undefined;
      };
      register_push_subscription: {
        Args: { p_endpoint: string; p_session_id: string; p_user_id: string };
        Returns: undefined;
      };
      remaining_mfa_recovery_codes: { Args: { p_user_id: string }; Returns: number };
      remove_calendar_recipient: {
        Args: {
          p_calendar_id: string;
          p_recipient_id: string;
          p_session_id: string;
          p_user_id: string;
        };
        Returns: boolean;
      };
      remove_contact: {
        Args: { p_contact_id: string; p_session_id: string; p_user_id: string };
        Returns: boolean;
      };
      remove_passkey_backup: {
        Args: { p_credential_id: string; p_session_id: string; p_user_id: string };
        Returns: boolean;
      };
      remove_push_subscription: {
        Args: { p_endpoint: string; p_session_id: string; p_user_id: string };
        Returns: undefined;
      };
      replace_item_media: {
        Args: {
          p_item_id: string;
          p_key_recipient_ids: string[];
          p_key_signatures: string[];
          p_media_type: string;
          p_photo_hash: string;
          p_photo_size: number;
          p_revision: number;
          p_session_id: string;
          p_thumbnail_hash: string;
          p_thumbnail_size: number;
          p_user_id: string;
          p_wrapped_keys: string[];
        };
        Returns: number;
      };
      reset_abandoned_signup: {
        Args: { p_session_id: string; p_user_id: string };
        Returns: undefined;
      };
      run_maintenance_purges: {
        Args: Record<PropertyKey, never>;
        Returns: {
          audit_events: number;
          auth_attempts: number;
          calendars: number;
          contact_invitation_cooldowns: number;
          contact_invitations: number;
          device_transfers: number;
          download_volume_buckets: number;
          expired_sessions: number;
          pending_items: number;
          released_pseudos: number;
          security_signal_counts: number;
        }[];
      };
      seal_device_transfer: {
        Args: {
          p_envelope: string;
          p_session_id: string;
          p_transfer_id: string;
          p_user_id: string;
          p_user_key_id: string;
        };
        Returns: undefined;
      };
      send_contact_invitation: {
        Args: {
          p_invitee_email?: string;
          p_invitee_pseudo?: string;
          p_inviter_id: string;
          p_session_id: string;
        };
        Returns: string;
      };
      set_calendar_title: {
        Args: {
          p_calendar_id: string;
          p_owner_sealed_title: string;
          p_owner_title_signature: string;
          p_recipient_ids: string[];
          p_recipient_sealed_titles: string[];
          p_recipient_title_signatures: string[];
          p_session_id: string;
          p_title_revision: number;
          p_user_id: string;
        };
        Returns: undefined;
      };
      set_contact_verification: {
        Args: {
          p_contact_id: string;
          p_key_id: string;
          p_session_id: string;
          p_signature: string;
          p_user_id: string;
        };
        Returns: boolean;
      };
      set_item_reaction: {
        Args: {
          p_author_signature: string;
          p_item_id: string;
          p_revision: number;
          p_sealed_for_author: string;
          p_sealed_for_sender: string;
          p_session_id: string;
          p_user_id: string;
        };
        Returns: undefined;
      };
      set_notification_preferences: {
        Args: { p_notify_by_email: boolean; p_session_id: string; p_user_id: string };
        Returns: undefined;
      };
      set_pseudo: {
        Args: { p_pseudo: string; p_session_id?: string; p_user_id: string };
        Returns: undefined;
      };
      start_device_transfer: {
        Args: { p_session_id: string; p_target_public_key: string; p_user_id: string };
        Returns: {
          expires_at: string;
          transfer_id: string;
        }[];
      };
      unknown_verified_mfa_factors: { Args: { p_user_id: string }; Returns: string[] };
    };
    Enums: {
      account_type: 'personal' | 'creator';
      audience_type: 'direct';
      calendar_visibility: 'private';
      contact_invitation_status: 'pending' | 'accepted' | 'declined' | 'cancelled';
      device_platform: 'web' | 'ios' | 'android';
      item_status: 'pending' | 'ready';
      media_type: 'photo' | 'video';
      notification_channel: 'email' | 'push';
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
};

type DatabaseWithoutInternals = Omit<Database, '__InternalSupabase'>;

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, 'public'>];

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema['Tables'] & DefaultSchema['Views'])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Tables'] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Views'])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Tables'] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Views'])[TableName] extends {
      Row: infer R;
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema['Tables'] & DefaultSchema['Views'])
    ? (DefaultSchema['Tables'] & DefaultSchema['Views'])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R;
      }
      ? R
      : never
    : never;

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema['Tables'] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Tables']
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Tables'][TableName] extends {
      Insert: infer I;
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema['Tables']
    ? DefaultSchema['Tables'][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I;
      }
      ? I
      : never
    : never;

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema['Tables'] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Tables']
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions['schema']]['Tables'][TableName] extends {
      Update: infer U;
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema['Tables']
    ? DefaultSchema['Tables'][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U;
      }
      ? U
      : never
    : never;

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    keyof DefaultSchema['Enums'] | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions['schema']]['Enums']
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions['schema']]['Enums'][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema['Enums']
    ? DefaultSchema['Enums'][DefaultSchemaEnumNameOrOptions]
    : never;

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    keyof DefaultSchema['CompositeTypes'] | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions['schema']]['CompositeTypes']
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions['schema']]['CompositeTypes'][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema['CompositeTypes']
    ? DefaultSchema['CompositeTypes'][PublicCompositeTypeNameOrOptions]
    : never;

export const Constants = {
  public: {
    Enums: {
      account_type: ['personal', 'creator'],
      audience_type: ['direct'],
      calendar_visibility: ['private'],
      contact_invitation_status: ['pending', 'accepted', 'declined', 'cancelled'],
      device_platform: ['web', 'ios', 'android'],
      item_status: ['pending', 'ready'],
      media_type: ['photo', 'video'],
      notification_channel: ['email', 'push'],
    },
  },
} as const;
