"""EMS's sharing API: the one place a reader reaches another tenant's shared content.

Its routes sit behind Porth's sharing authorizer and nothing else (template: the
SampleAppSharingFunction's routes name PorthSharingAuthorizer). The authorizer
establishes the reader exactly as the ordinary ones do, then hands this function the
sharing role's credentials, which read across tenants and write only the reader's own
tenant, the shared root and the track. Every object is checked by Porth's three-part
check on every request before it is returned or changed, and each read is tracked.
"""
