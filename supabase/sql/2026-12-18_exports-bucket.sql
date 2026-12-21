-- Private storage bucket for statement downloads (the receipts ZIP). One file per user, overwritten
-- on each download, reached only through a 10-minute signed link the server creates.
-- No storage policies on purpose: only the service role (the server) can read or write it.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('exports', 'exports', false, 52428800, array['application/zip'])
on conflict (id) do nothing;
