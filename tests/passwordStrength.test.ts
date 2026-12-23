import { describe, it, expect } from 'vitest';
import { validateNewPasswordStrength } from '../src/services/auth.service.js';

describe('validateNewPasswordStrength', () => {
  it('accepts a password with upper, lower, number and special character', () => {
    expect(() => validateNewPasswordStrength('Festa@2026')).not.toThrow();
  });

  it('rejects passwords shorter than 8 characters', () => {
    expect(() => validateNewPasswordStrength('Ab1@xyz')).toThrow(/8 caracteres/);
  });

  it('names every missing rule', () => {
    expect(() => validateNewPasswordStrength('abcdefgh')).toThrow(
      /uma letra maiúscula, um número, um caractere especial/
    );
    expect(() => validateNewPasswordStrength('ABCDEFG1!')).toThrow(/uma letra minúscula/);
  });
});

describe('obvious passwords', () => {
  const PERSONAL = ['João Pereira', 'jpereira@studioluz.com.br'];

  it.each([
    'Senha123!', 'Password1!', 'P@ssw0rd!', 'S3nh@2026', 'Admin@123', 'Mudar@123', 'Qwerty2026#', 'Abcd1234!',
    'Teste!123456', 'Aa1!Aa1!Aa1!', 'Brasil@2026', 'FotoQR@2026', '1q2w3e4R!', 'Flamengo#10', 'Aaaaaaa1!',
    'Joao@1990', 'Pereira#2026', 'StudioLuz1!',
  ])('rejects %s', (password) => {
    expect(() => validateNewPasswordStrength(password, PERSONAL)).toThrow(/fácil de adivinhar/);
  });

  it.each(['Festa@2026', 'Xk9!vbTq#22pL', 'Cavalo-Bateria-7-Grampo', 'Senha!k9Qz', 'Lua#Verde88', 'mT7$wPz1qR', 'Testemunha#Rio4'])(
    'accepts %s',
    (password) => {
      expect(() => validateNewPasswordStrength(password, PERSONAL)).not.toThrow();
    }
  );

  it('only treats the name as predictable for its owner', () => {
    expect(() => validateNewPasswordStrength('Pereira#2026', ['Ana', 'ana@example.com'])).not.toThrow();
  });
});

describe('registration password rules', () => {
  it('rejects a weak password before touching the database', async () => {
    const { registerWithPassword } = await import('../src/services/auth.service.js');
    await expect(
      registerWithPassword({ name: 'Ana Silva', email: 'ana@example.com', password: 'senhafraca' })
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/maiúscula/) });
  });
});
