"""Set up the reserved admin account. Read the password interactively or via stdin."""
import argparse
import getpass
import sys

from credential_store import CREATE_CREATED, PASSWORD_UPDATED, create_user, set_password

def main():
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument('users_file')
    cli.add_argument('--stdin',action='store_true')
    args=cli.parse_args()
    password = sys.stdin.readline().rstrip('\r\n') if args.stdin else getpass.getpass('New admin password: ')
    if not 8 <= len(password.encode('utf-8')) <= 72 or any(c in password for c in '\r\n\x00'):
        cli.error('Use a password of 8–72 UTF-8 bytes without control characters.')
    result = set_password(args.users_file, 'admin', password)
    if result != PASSWORD_UPDATED and create_user(args.users_file, 'admin', password) != CREATE_CREATED:
        cli.error('Admin changed concurrently; retry.')
    print('Reserved admin account secured.')

if __name__=='__main__':
    main()
